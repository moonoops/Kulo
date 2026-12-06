import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { buildCleanEnv, isRegularDir, isRegularFile, mkdirPrivate, sha256 } from "./capability-helpers.js";
import type { LoadedUpload, StoredUploadRecord } from "./uploads.js";

const require = createRequire(import.meta.url);
export const THUMBNAIL_VERSION = 2;
const MAX_EDGE = 960;
const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const THUMB_RE = /^(att_[a-z0-9_]{6,48})-[a-f0-9]{16}\.v(\d+)\.webp$/;
const DEMUXERS: Readonly<Record<string, string>> = { "image/png": "png_pipe", "image/jpeg": "jpeg_pipe", "image/webp": "webp_pipe" };
const ENV_KEYS = ["LANG", "LC_ALL", "LC_CTYPE", "PATH", "TMPDIR", "TEMP", "TMP", "SystemRoot"] as const;
const FSP = fs.promises;

export interface ThumbnailHit { filePath: string; size: number; etag: string; mimeType: "image/webp" }
export interface MediaThumbnailCacheOptions {
  dir: string; uploadsDir: string; ffmpegPath?: string; maxConcurrency?: number; maxQueued?: number;
  maxCacheBytes?: number; targetCacheBytes?: number; timeoutMs?: number; staleTmpAgeMs?: number;
  hotFileProtectMs?: number; now?: () => number;
}
type Outcome = { kind: "ok"; bytes: Buffer } | { kind: "deterministic_fail" | "transient_fail" | "encoder_missing" };

export function isValidWebpHeader(h: Buffer, total: number): boolean {
  if (h.length < 20 || !Number.isSafeInteger(total) || total < 20 || (total & 1) !== 0) return false;
  if (h.toString("ascii", 0, 4) !== "RIFF" || h.toString("ascii", 8, 12) !== "WEBP") return false;
  const riff = h.readUInt32LE(4);
  const fourcc = h.toString("ascii", 12, 16);
  const sz = h.readUInt32LE(16);
  if (riff < 12 || riff !== total - 8) return false;
  return fourcc === "VP8X" ? sz === 10 && total >= 38 : (fourcc === "VP8 " || fourcc === "VP8L") && sz > 0 && 20 + sz + (sz & 1) <= total;
}

export function isValidWebp(b: Buffer): boolean {
  if (!isValidWebpHeader(b, b.length)) return false;
  let off = 12;
  let bits = false;
  while (off < b.length) {
    if (off + 8 > b.length) return false;
    const id = b.toString("ascii", off, off + 4);
    const len = b.readUInt32LE(off + 4);
    const next = off + 8 + len + (len & 1);
    if (len <= 0 || next > b.length || next <= off) return false;
    if (id === "VP8 " || id === "VP8L") bits = true;
    off = next;
  }
  return off === b.length && bits;
}

const keyFor = (r: StoredUploadRecord) => `${r.id}-${(r.sha256 ?? sha256(`${r.id}:${r.size}`)).slice(0, 16)}`;
const etagFor = (r: StoredUploadRecord) => `"thumb-v${THUMBNAIL_VERSION}-${r.sha256 ?? `${r.id}-${r.size}`}"`;
const staticBypass = (r: StoredUploadRecord) =>
  r.kind !== "image" || !Object.hasOwn(DEMUXERS, r.mimeType) ||
  (r.width !== undefined && r.height !== undefined && (
    (r.size <= 150 * 1024 && r.width <= MAX_EDGE && r.height <= MAX_EDGE) ||
    r.width > 16_384 || r.height > 16_384 || r.width * r.height > 64_000_000
  ));

async function shouldSkipHeader(h: fs.promises.FileHandle, mime: string, size: number): Promise<boolean> {
  if (mime === "image/webp") {
    const b = Buffer.alloc(21);
    return (await h.read(b, 0, 21, 0)).bytesRead >= 21 && b.toString("ascii", 0, 4) === "RIFF" &&
      b.toString("ascii", 8, 12) === "WEBP" && b.toString("ascii", 12, 16) === "VP8X" && (b[20]! & 0x0a) !== 0;
  }
  if (mime !== "image/png") return false;
  const b = Buffer.alloc(8);
  if ((await h.read(b, 0, 8, 0)).bytesRead < 8 || !b.equals(PNG_SIG)) return false;
  for (let i = 0, off = 8; i < 64 && off + 8 <= size && (await h.read(b, 0, 8, off)).bytesRead >= 8; i++) {
    const t = b.toString("ascii", 4, 8);
    if (t === "acTL") return true;
    if (t === "IDAT" || t === "IEND") return false;
    const next = off + 12 + b.readUInt32BE(0);
    if (!Number.isSafeInteger(next) || next <= off || next > size) break;
    off = next;
  }
  return false;
}

export class MediaThumbnailCache {
  readonly dir: string;
  readonly #c: {
    up: string; bin?: string; conc: number; queued: number; maxB: number;
    targetB: number; timeout: number; stale: number; hot: number; now: () => number;
  };
  #closed = false;
  #noEnc = false;
  #ffmpeg: string | null | undefined;
  #ready = false;
  #pruning = false;
  #writes = 0;
  #active = 0;
  #waiters: Array<(ok: boolean) => void> = [];
  #inflight = new Map<string, Promise<ThumbnailHit | null>>();
  #skipped = new Set<string>();
  #life = new AbortController();

  constructor(o: MediaThumbnailCacheOptions) {
    this.dir = path.resolve(o.dir);
    const maxB = Math.max(1024, o.maxCacheBytes ?? 256 * 1024 * 1024);
    this.#c = {
      up: path.resolve(o.uploadsDir), bin: o.ffmpegPath, conc: Math.max(1, o.maxConcurrency ?? 2),
      queued: Math.max(0, o.maxQueued ?? 16), maxB, targetB: Math.min(maxB, Math.max(0, o.targetCacheBytes ?? 192 * 1024 * 1024)),
      timeout: Math.max(200, o.timeoutMs ?? 10_000), stale: Math.max(0, o.staleTmpAgeMs ?? 300_000),
      hot: Math.max(0, o.hotFileProtectMs ?? 60_000), now: o.now ?? Date.now,
    };
  }

  isDeterministicBypass(r: StoredUploadRecord): boolean { return staticBypass(r) || this.#skipped.has(keyFor(r)); }
  fastEtag(r: StoredUploadRecord): string | undefined { return this.#closed || !r.sha256 || this.isDeterministicBypass(r) ? undefined : etagFor(r); }

  async getOrCreate(loaded: LoadedUpload): Promise<ThumbnailHit | null> {
    if (this.#closed || this.isDeterministicBypass(loaded.record)) return null;
    const key = keyFor(loaded.record);
    const cur = this.#inflight.get(key);
    if (cur) return cur;
    const work = this.#resolve(loaded, key).finally(() => (this.#inflight.get(key) === work ? this.#inflight.delete(key) : false));
    this.#inflight.set(key, work);
    return work;
  }

  async #resolve(loaded: LoadedUpload, key: string) {
    if (!await this.#ensureDir()) return null;
    const fp = path.join(this.dir, `${key}.v${THUMBNAIL_VERSION}.webp`);
    const etag = etagFor(loaded.record);
    const hit = await this.#statHit(fp, etag);
    return hit || this.#noEnc ? hit : this.#generate(loaded, key, fp, etag);
  }

  async prune(): Promise<void> {
    if (this.#closed || this.#pruning) return;
    this.#pruning = true;
    try {
      const entries = await FSP.readdir(this.dir, { withFileTypes: true }).catch(() => null);
      if (!entries) return;
      const now = this.#c.now();
      const live: Array<{ abs: string; size: number; mtimeMs: number }> = [];
      let total = 0;
      for (const e of entries) {
        const abs = path.join(this.dir, e.name);
        const st = await FSP.lstat(abs).catch(() => null);
        if (!st || !isRegularFile(st)) continue;
        if (e.name.startsWith(".") && e.name.endsWith(".tmp")) {
          if (st.mtimeMs < now - this.#c.stale) await FSP.rm(abs, { force: true }).catch(() => {});
          continue;
        }
        const m = THUMB_RE.exec(e.name);
        if (!m) continue;
        if (m[2] !== String(THUMBNAIL_VERSION) || !fs.existsSync(path.join(this.#c.up, `${m[1]}.meta.json`))) {
          await FSP.rm(abs, { force: true }).catch(() => {});
          continue;
        }
        total += st.size;
        live.push({ abs, size: st.size, mtimeMs: st.mtimeMs });
      }
      if (total <= this.#c.maxB) return;
      live.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const it of live) {
        if (total <= this.#c.targetB) break;
        if (it.mtimeMs < now - this.#c.hot && await FSP.rm(it.abs, { force: true }).then(() => true, () => false)) total -= it.size;
      }
    } finally { this.#pruning = false; }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#life.abort(new Error("Thumbnail cache closed"));
    for (const r of this.#waiters.splice(0)) r(false);
  }

  #skip(key: string): null {
    this.#skipped.delete(key);
    this.#skipped.add(key);
    if (this.#skipped.size > 512) this.#skipped.delete(this.#skipped.values().next().value!);
    return null;
  }

  async #ensureDir() {
    if (this.#ready) return true;
    try {
      await mkdirPrivate(this.dir);
      const [p, d] = await Promise.all([FSP.lstat(path.dirname(this.dir)), FSP.lstat(this.dir)]);
      if (!isRegularDir(p) || !isRegularDir(d)) return false;
      await FSP.chmod(this.dir, 0o700);
    } catch { return false; }
    this.#ready = true;
    void this.prune();
    return true;
  }

  async #statHit(fp: string, etag: string): Promise<ThumbnailHit | null> {
    const h = await FSP.open(fp, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW).catch(() => null);
    if (!h) return null;
    try {
      const st = await h.stat();
      const head = Buffer.alloc(20);
      if (!st.isFile()) return null;
      if (st.size >= 20 && (await h.read(head, 0, 20, 0)).bytesRead >= 20 && isValidWebpHeader(head, st.size)) {
        return { filePath: fp, size: st.size, etag, mimeType: "image/webp" };
      }
      await h.close().catch(() => {});
      await FSP.rm(fp, { force: true }).catch(() => {});
      return null;
    } catch { return null; }
    finally { await h.close().catch(() => {}); }
  }

  async #encoder() {
    if (this.#noEnc) return null;
    if (this.#ffmpeg !== undefined) return this.#ffmpeg;
    let bin = this.#c.bin ?? null;
    if (!bin) {
      try {
        bin = path.join(path.dirname(require.resolve("ffmpeg-static/package.json")), process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg");
      } catch { bin = null; }
    }
    if (bin && await FSP.access(bin, fs.constants.X_OK).then(() => true, () => false)) return (this.#ffmpeg = bin);
    this.#noEnc = true;
    return (this.#ffmpeg = null);
  }

  async #generate(loaded: LoadedUpload, key: string, fp: string, etag: string): Promise<ThumbnailHit | null> {
    const acquired = !this.#closed && (
      this.#active < this.#c.conc ? (++this.#active, true)
        : this.#waiters.length < this.#c.queued ? await new Promise<boolean>((r) => this.#waiters.push(r)) : false
    );
    if (!acquired) return null;
    try {
      if (this.#closed) return null;
      const hit = await this.#statHit(fp, etag);
      if (hit) return hit;
      const bin = await this.#encoder();
      const demuxer = DEMUXERS[loaded.record.mimeType];
      const h = bin && demuxer ? await FSP.open(loaded.filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW).catch(() => null) : null;
      if (!h) return null;
      let out: Outcome;
      try {
        const st = await h.stat();
        if (!st.isFile() || st.size !== loaded.record.size) return null;
        if (await shouldSkipHeader(h, loaded.record.mimeType, st.size)) return this.#skip(key);
        out = await this.#transcode(bin!, demuxer!, h, loaded.filePath);
      } finally { await h.close().catch(() => {}); }
      if (out.kind === "encoder_missing") return ((this.#noEnc = true), null);
      if (out.kind === "deterministic_fail") return this.#skip(key);
      if (out.kind !== "ok") return null;
      if (!isValidWebp(out.bytes) || out.bytes.length >= loaded.record.size * 0.9) return this.#skip(key);
      const tmp = path.join(this.dir, `.${path.basename(fp)}.${crypto.randomBytes(6).toString("hex")}.tmp`);
      const saved = await FSP.writeFile(tmp, out.bytes, { flag: "wx", mode: 0o600 })
        .then(() => FSP.rename(tmp, fp)).then(() => true, () => false)
        .finally(() => FSP.rm(tmp, { force: true }).catch(() => {}));
      if (!saved) return null;
      if (++this.#writes >= 32) {
        this.#writes = 0;
        void this.prune();
      }
      return { filePath: fp, size: out.bytes.length, etag, mimeType: "image/webp" };
    } finally {
      this.#active = Math.max(0, this.#active - 1);
      if (!this.#closed && this.#waiters.length && this.#active < this.#c.conc) {
        this.#active++;
        this.#waiters.shift()!(true);
      }
    }
  }

  #transcode(bin: string, demuxer: string, h: fs.promises.FileHandle, srcPath: string): Promise<Outcome> {
    if (this.#life.signal.aborted) return Promise.resolve({ kind: "transient_fail" });
    const args = [
      "-nostdin", "-hide_banner", "-loglevel", "error", "-protocol_whitelist", "pipe", "-max_alloc", "268435456",
      "-max_pixels", "67108864", "-f", demuxer, "-i", "pipe:0", "-map", "0:v:0", "-an", "-sn", "-dn", "-frames:v", "1",
      "-threads", "1", "-vf", `scale=w=min(${MAX_EDGE}\\,iw):h=min(${MAX_EDGE}\\,ih):force_original_aspect_ratio=decrease`,
      "-c:v", "libwebp", "-quality", "80", "-compression_level", "4", "-f", "image2pipe", "pipe:1",
    ];
    return new Promise((resolve) => {
      const child = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"], shell: false, windowsHide: true, env: buildCleanEnv(process.env, {}, ENV_KEYS) });
      const chunks: Buffer[] = [];
      const src = fs.createReadStream(srcPath, { fd: h.fd, start: 0, autoClose: false });
      let outB = 0;
      let errB = 0;
      let done = false;
      let killed: "timeout" | "abort" | "oversize" | undefined;
    const finish = (o: Outcome) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      this.#life.signal.removeEventListener("abort", onAbort);
      src.destroy();
      resolve(o);
    };
    const kill = (r: "timeout" | "abort" | "oversize") => {
      killed ??= r;
      src.destroy();
      child.kill("SIGKILL");
    };
    const onAbort = () => kill("abort");
    const timer = setTimeout(() => kill("timeout"), this.#c.timeout);
    timer.unref();
    this.#life.signal.addEventListener("abort", onAbort, { once: true });
    child.stdin.on("error", () => {});
    src.on("error", () => kill("abort"));
    src.pipe(child.stdin);
    child.stdout.on("data", (c: Buffer | string) => {
      const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
      if ((outB += b.length) > 2 * 1024 * 1024) kill("oversize");
      else chunks.push(b);
    });
    child.stderr.on("data", (c: Buffer | string) => {
      if ((errB += Buffer.isBuffer(c) ? c.length : Buffer.byteLength(c)) > 16_384) child.stderr.pause();
    });
    child.once("error", (e: NodeJS.ErrnoException) =>
      finish({ kind: e.code === "ENOENT" || e.code === "EACCES" ? "encoder_missing" : "transient_fail" }));
    child.once("close", (code, sig) => finish(
      killed === "timeout" || killed === "abort" ? { kind: "transient_fail" }
        : killed === "oversize" ? { kind: "deterministic_fail" }
        : code === 0 && !sig ? { kind: "ok", bytes: Buffer.concat(chunks, outB) }
        : { kind: code !== null && code !== 0 ? "deterministic_fail" : "transient_fail" },
    ));
    });
  }
}
