import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type * as P from "@kulo/protocol";
import { hubFetch } from "./core/http-client.js";
import {
  findLocalRawRagPresetById,
  isAllowedModelDownloadHost,
  type LocalRawRagDownloadSource,
  type LocalRawRagPresetSpec,
} from "./rawrag-local-presets.js";

const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;
const HEADER_TIMEOUT_MS = 15_000;
const STALL_TIMEOUT_MS = 45_000;
export const SAFE_DIR_ID_RE = /^[a-zA-Z0-9._-]+$/;

const LEGACY_LABELS: Record<string, string> = {
  "local-e5-small": "multilingual-e5-small (旧版)",
  "local-bge-reranker-base": "bge-reranker-base (旧版)",
};

export class LocalRawRagError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "LocalRawRagError";
  }
}

export function failLocal(code: string, msg: string): never {
  throw new LocalRawRagError(code, msg);
}

export function exeNameForPlatform(platform = process.platform): string {
  return platform === "win32" ? "llama-server.exe" : "llama-server";
}

export function detectDefaultBackend(platform = process.platform): "metal" | "vulkan" | "cpu" {
  if (platform === "darwin" && process.arch === "arm64") return "metal";
  return "vulkan";
}

export function resolveBundledLlamaServerPath(): { binaryPath?: string; tag?: string; backend: "metal" | "vulkan" | "cpu" } {
  const exe = exeNameForPlatform();
  const targetDir = `llama-${process.platform}-${process.arch}`;
  const candidates = [
    fileURLToPath(new URL(`../native/${targetDir}/${exe}`, import.meta.url)),
    path.resolve(process.cwd(), "packages/hub/native", targetDir, exe),
  ];
  for (const cand of candidates) {
    if (!existsSync(cand)) continue;
    let tag: string | undefined;
    let backend: "metal" | "vulkan" | "cpu" = detectDefaultBackend();
    try {
      const m = JSON.parse(readFileSync(path.join(path.dirname(cand), ".manifest.json"), "utf8")) as { tag?: string; gpu?: string };
      if (typeof m.tag === "string") tag = m.tag;
      if (m.gpu === "metal" || m.gpu === "vulkan" || m.gpu === "cpu") backend = m.gpu;
    } catch { /* manifest optional */ }
    return { binaryPath: cand, tag, backend };
  }
  const pathDirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const cand = path.join(dir, exe);
    if (existsSync(cand)) return { binaryPath: cand, backend: detectDefaultBackend() };
  }
  return { backend: detectDefaultBackend() };
}

export async function dirSizeBytes(dir: string): Promise<number> {
  let total = 0;
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    try {
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) total += await dirSizeBytes(full);
      else if (e.isFile()) total += (await fs.lstat(full)).size;
    } catch { /* skip vanishing entry */ }
  }
  return total;
}

export async function verifyPresetDir(dir: string, spec: LocalRawRagPresetSpec, verifySha: boolean, idle?: () => boolean): Promise<boolean> {
  const abs = path.join(dir, spec.localName);
  let st;
  try {
    st = await fs.lstat(abs);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
  if (!st.isFile() || st.isSymbolicLink()) return false;
  const matchedSources = spec.sources.filter((s) => s.bytes === st.size);
  if (!matchedSources.length) return false;
  if (!verifySha) return true;
  const h = createHash("sha256");
  for await (const c of createReadStream(abs)) {
    if (idle && !idle()) return false;
    h.update(c as Buffer);
  }
  const digest = h.digest("hex");
  return matchedSources.some((s) => s.sha256 === digest);
}

export async function scanLegacyModelDirs(
  cacheRoot: string,
  activePrepDirs: ReadonlySet<string>,
): Promise<P.RawRagLegacyLocalModel[]> {
  let entries;
  try {
    entries = await fs.readdir(cacheRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: P.RawRagLegacyLocalModel[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const name = entry.name;
    if (findLocalRawRagPresetById(name)) continue;
    if (name.startsWith(".prepare-")) {
      const full = path.join(cacheRoot, name);
      if (!activePrepDirs.has(full)) {
        await fs.rm(full, { recursive: true, force: true }).catch(() => {});
      }
      continue;
    }
    if (!SAFE_DIR_ID_RE.test(name)) continue;
    const bytes = await dirSizeBytes(path.join(cacheRoot, name));
    out.push({
      id: name,
      label: LEGACY_LABELS[name] ?? `${name} (旧版)`,
      bytes,
      sizeMb: Math.max(1, Math.round(bytes / (1024 * 1024))),
    });
  }
  return out.sort((a, b) => b.bytes - a.bytes || a.id.localeCompare(b.id));
}

async function downloadSource(
  source: LocalRawRagDownloadSource,
  destPath: string,
  opts: {
    lifeSignal: AbortSignal;
    cancelSignal: AbortSignal;
    customFetch?: typeof globalThis.fetch;
    onProgress: (doneBytes: number) => void;
    headerTimeoutMs?: number;
    stallTimeoutMs?: number;
  },
): Promise<void> {
  const totalTimeoutSig = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  const overallSig = AbortSignal.any([opts.lifeSignal, opts.cancelSignal, totalTimeoutSig]);
  const headerTimeoutMs = Math.max(10, opts.headerTimeoutMs ?? HEADER_TIMEOUT_MS);
  const stallTimeoutMs = Math.max(10, opts.stallTimeoutMs ?? STALL_TIMEOUT_MS);
  let url = new URL(source.url);
  let res: Response | undefined;
  let activeAttemptCtrl: AbortController | undefined;
  for (let hop = 0; hop <= 6; hop++) {
    if (url.protocol !== "https:" || !isAllowedModelDownloadHost(url.hostname) || url.username || url.password) {
      failLocal("rawrag_download_origin", "本机模型下载来源不在安全白名单内。");
    }
    const attemptCtrl = new AbortController();
    const reqSig = AbortSignal.any([overallSig, attemptCtrl.signal]);
    const headerTimer = setTimeout(() => {
      attemptCtrl.abort(new LocalRawRagError("rawrag_download_header_timeout", "模型下载响应超时，正在切换镜像。"));
    }, headerTimeoutMs);
    headerTimer.unref?.();
    try {
      res = opts.customFetch
        ? await opts.customFetch(url, { signal: reqSig, redirect: "manual" })
        : await hubFetch(url, { signal: reqSig, redirect: "manual", timeoutMs: 0 });
    } catch (err) {
      if (attemptCtrl.signal.aborted && attemptCtrl.signal.reason instanceof LocalRawRagError) {
        throw attemptCtrl.signal.reason;
      }
      if (totalTimeoutSig.aborted && !opts.cancelSignal.aborted && !opts.lifeSignal.aborted) {
        failLocal("rawrag_download_timeout", "本机模型下载总耗时超出限制，请重试。");
      }
      throw err;
    } finally {
      clearTimeout(headerTimer);
    }
    if (![301, 302, 303, 307, 308].includes(res.status)) {
      activeAttemptCtrl = attemptCtrl;
      break;
    }
    const loc = res.headers.get("location");
    await res.body?.cancel().catch(() => {});
    if (!loc || hop === 6) failLocal("rawrag_download_redirect", "本机模型下载跳转失败。");
    url = new URL(loc, url);
  }
  if (!res?.ok || !res.body) {
    const status = res?.status;
    await res?.body?.cancel().catch(() => {});
    failLocal(
      "rawrag_download_failed",
      status ? `本机模型下载失败（HTTP ${status}），请检查网络或代理设置后重试。` : "本机模型下载失败，请检查网络或代理设置后重试。",
    );
  }
  const decl = res.headers.get("content-length");
  if (decl && Number(decl) !== source.bytes) {
    await res.body.cancel().catch(() => {});
    failLocal("rawrag_download_size", "本机模型文件大小与预期不符。");
  }
  const out = await fs.open(destPath, "wx", 0o600);
  const reader = res.body.getReader();
  const hash = createHash("sha256");
  let written = 0;
  try {
    for (;;) {
      let stallTimer: ReturnType<typeof setTimeout> | undefined;
      const readRes = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          stallTimer = setTimeout(() => {
            const stallErr = new LocalRawRagError("rawrag_download_stalled", "模型下载连接超时，正在切换镜像。");
            activeAttemptCtrl?.abort(stallErr);
            reject(stallErr);
          }, stallTimeoutMs);
          stallTimer.unref?.();
        }),
      ]).finally(() => { if (stallTimer) clearTimeout(stallTimer); });
      if (readRes.done) break;
      overallSig.throwIfAborted();
      const value = readRes.value;
      if (!value?.byteLength) continue;
      if ((written += value.byteLength) > source.bytes) {
        failLocal("rawrag_download_size", "本机模型超出预期大小上限。");
      }
      hash.update(value);
      await out.writeFile(value);
      opts.onProgress(written);
    }
    if (written !== source.bytes || hash.digest("hex") !== source.sha256) {
      failLocal("rawrag_model_checksum", "本机模型 SHA-256 校验失败，请重试。");
    }
  } catch (err) {
    if (activeAttemptCtrl?.signal.aborted && activeAttemptCtrl.signal.reason instanceof LocalRawRagError) {
      throw activeAttemptCtrl.signal.reason;
    }
    if (totalTimeoutSig.aborted && !opts.cancelSignal.aborted && !opts.lifeSignal.aborted) {
      failLocal("rawrag_download_timeout", "本机模型下载总耗时超出限制，请重试。");
    }
    throw err;
  } finally {
    await reader.cancel().catch(() => {});
    await out.close().catch(() => {});
  }
}

export async function downloadPresetToDir(opts: {
  cacheRoot: string;
  spec: LocalRawRagPresetSpec;
  targetDir: string;
  activePrepDirs: Set<string>;
  lifeSignal: AbortSignal;
  cancelSignal: AbortSignal;
  customFetch?: typeof globalThis.fetch;
  headerTimeoutMs?: number;
  stallTimeoutMs?: number;
  onProgress: (progress: number, downloadedBytes: number, totalBytes: number) => void;
}): Promise<void> {
  const { cacheRoot, spec, targetDir, activePrepDirs, lifeSignal, cancelSignal, customFetch, headerTimeoutMs, stallTimeoutMs, onProgress } = opts;
  const tmpDir = await fs.mkdtemp(path.join(cacheRoot, `.prepare-${spec.id}-`));
  activePrepDirs.add(tmpDir);
  try {
    let lastErr: unknown;
    let downloaded = false;
    for (const source of spec.sources) {
      cancelSignal.throwIfAborted();
      lifeSignal.throwIfAborted();
      const dest = path.join(tmpDir, spec.localName);
      await fs.rm(dest, { force: true }).catch(() => {});
      let lastWritten = 0;
      const startedAt = Date.now();
      try {
        let lastEmit = 0;
        await downloadSource(source, dest, {
          lifeSignal,
          cancelSignal,
          customFetch,
          headerTimeoutMs,
          stallTimeoutMs,
          onProgress: (doneBytes) => {
            lastWritten = doneBytes;
            const now = Date.now();
            const pct = Math.min(99, Math.floor((doneBytes / source.bytes) * 99));
            if (now - lastEmit >= 180 || doneBytes === source.bytes) {
              lastEmit = now;
              onProgress(pct, doneBytes, source.bytes);
            }
          },
        });
        if (!customFetch) {
          console.log(`[KuloRawRAG] Downloaded preset=${spec.id} mirror=${source.mirror} bytes=${source.bytes} elapsedMs=${Date.now() - startedAt}`);
        }
        downloaded = true;
        break;
      } catch (err) {
        if (cancelSignal.aborted || lifeSignal.aborted) throw err;
        lastErr = err;
        if (!customFetch) {
          const code = err instanceof LocalRawRagError ? err.code : (err instanceof Error ? err.name : "error");
          const detail = err instanceof Error ? err.message : String(err);
          console.error(`[KuloRawRAG] Download failed (preset=${spec.id}, mirror=${source.mirror}, bytes=${lastWritten}/${source.bytes}, elapsedMs=${Date.now() - startedAt}, code=${code}): ${detail}`);
        }
        if (
          customFetch
          && err instanceof LocalRawRagError
          && ["rawrag_download_origin", "rawrag_download_size", "rawrag_model_checksum"].includes(err.code)
        ) {
          throw err;
        }
      }
    }
    if (!downloaded) {
      if (
        lastErr instanceof LocalRawRagError
        && (lastErr.code === "rawrag_download_stalled" || lastErr.code === "rawrag_download_header_timeout")
      ) {
        failLocal(lastErr.code, "本机模型下载超时，请检查网络或代理设置后重试。");
      }
      throw lastErr instanceof Error
        ? lastErr
        : new LocalRawRagError("rawrag_download_failed", "本机模型下载失败，请检查网络或代理设置后重试。");
    }
    if (!await verifyPresetDir(tmpDir, spec, true)) {
      failLocal("rawrag_model_checksum", "本机模型校验失败，请重试。");
    }
    await fs.rm(targetDir, { recursive: true, force: true });
    await fs.rename(tmpDir, targetDir);
  } catch (err) {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  } finally {
    activePrepDirs.delete(tmpDir);
  }
}
