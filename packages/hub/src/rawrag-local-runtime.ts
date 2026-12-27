import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type * as P from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import type { RawRagRerankHit } from "./rawrag-client.js";
import {
  detectDefaultBackend,
  downloadPresetToDir,
  failLocal,
  LocalRawRagError,
  resolveBundledLlamaServerPath,
  SAFE_DIR_ID_RE,
  scanLegacyModelDirs,
  verifyPresetDir,
} from "./rawrag-local-cache.js";
import {
  DEFAULT_LOCAL_EMBEDDING_PRESET,
  DEFAULT_LOCAL_RERANK_PRESET,
  LOCAL_EMBEDDING_PRESETS,
  LOCAL_RERANK_PRESETS,
  findLocalRawRagPreset,
  findLocalRawRagPresetById,
  formatQwen3EmbedInput,
  isAllowedModelDownloadHost,
  normalizeAndTruncateVector,
  type LocalRawRagDownloadSource,
  type LocalRawRagPresetSpec,
  type LocalRawRagRole,
} from "./rawrag-local-presets.js";

export {
  DEFAULT_LOCAL_EMBEDDING_PRESET,
  DEFAULT_LOCAL_RERANK_PRESET,
  LOCAL_EMBEDDING_PRESETS,
  LOCAL_RERANK_PRESETS,
  LocalRawRagError,
  findLocalRawRagPreset,
  findLocalRawRagPresetById,
  isAllowedModelDownloadHost,
  resolveBundledLlamaServerPath,
  type LocalRawRagDownloadSource,
  type LocalRawRagPresetSpec,
  type LocalRawRagRole,
};

const IDLE_TTL_MS = 5 * 60_000;
const HARD_RPC_WATCHDOG_MS = 30_000;
const HARD_LOAD_WATCHDOG_MS = 90_000;
const MAX_CONSECUTIVE_INTERACTIVE = 5;
const SOCKET_EXIT_GRACE_MS = 100;
const LOW_RAM_BYTES = 24 * 1024 * 1024 * 1024;
const LARGE_MODEL_BYTES = 1_500_000_000;

export interface LocalRawRagPresetStatus {
  state: P.RawRagLocalPresetState;
  progress?: number;
  downloadedBytes?: number;
  totalBytes?: number;
  dim?: number;
  error?: string;
}

export interface LocalRawRagEngineInfo extends P.RawRagEngineStatus {
  binaryPath?: string;
}

export interface LocalRawRagRuntimeOptions {
  stateDir: string;
  fetch?: typeof globalThis.fetch;
  allowExternalDownloadInTest?: boolean;
  onStatus?: () => void;
  serverBinary?: string;
  serverCommand?: readonly string[];
  localFetch?: typeof globalThis.fetch;
  idleTtlMs?: number;
  downloadHeaderTimeoutMs?: number;
  downloadStallTimeoutMs?: number;
}

type RpcPriority = "interactive" | "background";

interface QueuedTask<T> {
  priority: RpcPriority;
  hardTimeoutMs: number;
  softTimer?: ReturnType<typeof setTimeout>;
  cancelled: boolean;
  settled: boolean;
  run: (signal: AbortSignal) => Promise<T>;
  resolve: (v: T) => void;
  reject: (e: Error) => void;
  onLateResolve?: (v: T) => void;
}

interface RoleSlot {
  role: LocalRawRagRole;
  presetId: string;
  spec: LocalRawRagPresetSpec;
  port: number;
  apiKey: string;
  child: ChildProcess;
  gpuOffload: boolean;
  idleTimer: ReturnType<typeof setTimeout> | null;
  stderrTail: string[];
}

interface RoleQueueState {
  active: boolean;
  activeController: AbortController | null;
  interactive: QueuedTask<unknown>[];
  background: QueuedTask<unknown>[];
  interactiveStreak: number;
  drainResolvers: Array<() => void>;
}

const createRoleQueue = (): RoleQueueState => ({
  active: false,
  activeController: null,
  interactive: [],
  background: [],
  interactiveStreak: 0,
  drainResolvers: [],
});

async function allocateLoopbackPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function serverEnv(binaryPath: string, apiKey: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { LANG: "C.UTF-8", LLAMA_API_KEY: apiKey };
  for (const k of ["PATH", "HOME", "SystemRoot", "SYSTEMROOT", "USERPROFILE", "TEMP", "TMP", "TMPDIR", "XDG_CACHE_HOME", "VK_ICD_FILENAMES", "LD_LIBRARY_PATH"]) {
    if (process.env[k]) env[k] = process.env[k];
  }
  if (process.platform === "linux") {
    const binDir = path.dirname(binaryPath);
    env.LD_LIBRARY_PATH = env.LD_LIBRARY_PATH ? `${binDir}:${env.LD_LIBRARY_PATH}` : binDir;
  }
  return env;
}

export class LocalRawRagRuntime {
  readonly #opts: LocalRawRagRuntimeOptions;
  readonly #cacheRoot: string;
  readonly #life = new AbortController();
  readonly #statusMap = new Map<string, LocalRawRagPresetStatus>();
  readonly #prepInflight = new Map<string, { promise: Promise<void>; controller: AbortController }>();
  readonly #activePrepDirs = new Set<string>();
  readonly #slots: Record<LocalRawRagRole, RoleSlot | null> = { embedding: null, rerank: null };
  readonly #slotGen: Record<LocalRawRagRole, number> = { embedding: 0, rerank: 0 };
  readonly #spawningChild: Record<LocalRawRagRole, ChildProcess | null> = { embedding: null, rerank: null };
  readonly #spawningAbort: Record<LocalRawRagRole, AbortController | null> = { embedding: null, rerank: null };
  readonly #startInflight = new Map<LocalRawRagRole, { presetId: string; promise: Promise<RoleSlot> }>();
  readonly #queues: Record<LocalRawRagRole, RoleQueueState> = {
    embedding: createRoleQueue(),
    rerank: createRoleQueue(),
  };
  #forceCpu = false;
  #closed = false;

  constructor(opts: LocalRawRagRuntimeOptions) {
    this.#opts = opts;
    this.#cacheRoot = path.join(path.resolve(opts.stateDir), "cache", "rawrag-models");
  }

  getEngineInfo(): LocalRawRagEngineInfo {
    if (this.#opts.serverCommand?.length) {
      return { available: true, backend: detectDefaultBackend(), binaryPath: this.#opts.serverCommand[0] };
    }
    const override = this.#opts.serverBinary ?? process.env.KULO_RAWRAG_LLAMA_SERVER;
    if (override) {
      return existsSync(override)
        ? { available: true, backend: detectDefaultBackend(), binaryPath: override }
        : { available: false, backend: detectDefaultBackend(), error: "指定的本地 GPU 推理引擎路径不存在。" };
    }
    const bundled = resolveBundledLlamaServerPath();
    if (bundled.binaryPath) {
      return { available: true, backend: bundled.backend, tag: bundled.tag, binaryPath: bundled.binaryPath };
    }
    return { available: false, backend: bundled.backend, error: "未找到内置 GPU 推理引擎（llama-server），请重新安装或升级 Kulo。" };
  }

  presetDir(presetId: string): string {
    return path.join(this.#cacheRoot, presetId);
  }

  async getStatus(role: LocalRawRagRole, presetId: string): Promise<LocalRawRagPresetStatus> {
    const spec = findLocalRawRagPreset(role, presetId);
    if (!spec) return { state: "error", error: "未知的本机模型预设。" };
    const cached = this.#statusMap.get(presetId);
    if (cached && (cached.state === "preparing" || cached.state === "error")) return { ...cached };
    const ok = await verifyPresetDir(this.presetDir(presetId), spec, false).catch(() => false);
    const next: LocalRawRagPresetStatus = ok
      ? { state: "ready", downloadedBytes: spec.bytes, totalBytes: spec.bytes, ...(spec.dim ? { dim: spec.dim } : {}) }
      : { state: "unprepared", totalBytes: spec.bytes };
    this.#statusMap.set(presetId, next);
    return next;
  }

  async listPresetsWithStatus(): Promise<P.RawRagStateView["localPresets"]> {
    const mapPreset = async <T extends P.RawRagLocalEmbeddingPreset | P.RawRagLocalRerankPreset>(spec: LocalRawRagPresetSpec): Promise<T> => {
      const st = await this.getStatus(spec.role, spec.id);
      return {
        id: spec.id,
        label: spec.label,
        tier: spec.tier,
        sizeMb: spec.sizeMb,
        bytes: spec.bytes,
        ...(spec.role === "embedding" ? { dim: spec.dim ?? 1024 } : {}),
        state: st.state,
        ...(st.progress !== undefined ? { progress: st.progress } : {}),
        ...(st.downloadedBytes !== undefined ? { downloadedBytes: st.downloadedBytes } : {}),
        ...(st.error ? { error: st.error } : {}),
      } as T;
    };
    const [embedding, rerank] = await Promise.all([
      Promise.all(LOCAL_EMBEDDING_PRESETS.map((p) => mapPreset<P.RawRagLocalEmbeddingPreset>(p))),
      Promise.all(LOCAL_RERANK_PRESETS.map((p) => mapPreset<P.RawRagLocalRerankPreset>(p))),
    ]);
    return { embedding, rerank };
  }

  listLegacyModels(): Promise<P.RawRagLegacyLocalModel[]> {
    return scanLegacyModelDirs(this.#cacheRoot, this.#activePrepDirs);
  }

  #setStatus(presetId: string, next: LocalRawRagPresetStatus): void {
    const prev = this.#statusMap.get(presetId);
    if (
      prev?.state === next.state
      && prev?.progress === next.progress
      && prev?.downloadedBytes === next.downloadedBytes
      && prev?.error === next.error
      && prev?.dim === next.dim
    ) return;
    this.#statusMap.set(presetId, next);
    this.#opts.onStatus?.();
  }

  startPrepare(role: LocalRawRagRole, presetId: string): Promise<void> {
    if (this.#closed) return Promise.reject(new LocalRawRagError("rawrag_closed", "本地 RawRAG 运行时已关闭。"));
    const spec = findLocalRawRagPreset(role, presetId);
    if (!spec) return Promise.reject(new LocalRawRagError("rawrag_unknown_preset", "未知的本机模型预设。"));
    const existing = this.#prepInflight.get(presetId);
    if (existing) return existing.promise;

    const controller = new AbortController();
    this.#setStatus(spec.id, { state: "preparing", progress: 0, downloadedBytes: 0, totalBytes: spec.bytes });
    const promise = this.#prepareImpl(spec, controller.signal)
      .catch((err) => {
        if (controller.signal.aborted && !this.#closed) {
          this.#setStatus(presetId, { state: "unprepared", totalBytes: spec.bytes });
          return;
        }
        if (!this.#closed) {
          const msg = err instanceof LocalRawRagError ? err.message : "本机模型下载失败，请检查网络后重试。";
          this.#setStatus(presetId, { state: "error", error: msg, totalBytes: spec.bytes });
        }
        throw err;
      })
      .finally(() => {
        if (this.#prepInflight.get(presetId)?.promise === promise) this.#prepInflight.delete(presetId);
      });
    this.#prepInflight.set(presetId, { promise, controller });
    return promise;
  }

  prepare(role: LocalRawRagRole, presetId: string): Promise<void> {
    return this.startPrepare(role, presetId);
  }

  async cancelPrepare(presetId?: string): Promise<void> {
    const targets = presetId
      ? (this.#prepInflight.has(presetId) ? [[presetId, this.#prepInflight.get(presetId)!] as const] : [])
      : [...this.#prepInflight.entries()];
    for (const [id, entry] of targets) {
      entry.controller.abort();
      await entry.promise.catch(() => {});
      const spec = findLocalRawRagPresetById(id);
      if (spec) {
        const ready = await verifyPresetDir(this.presetDir(id), spec, false).catch(() => false);
        this.#setStatus(id, ready
          ? { state: "ready", downloadedBytes: spec.bytes, totalBytes: spec.bytes, ...(spec.dim ? { dim: spec.dim } : {}) }
          : { state: "unprepared", totalBytes: spec.bytes });
      }
    }
  }

  async deletePreset(presetId: string): Promise<{ deleted: boolean; isLegacy: boolean }> {
    if (!SAFE_DIR_ID_RE.test(presetId) || presetId === "." || presetId === "..") {
      failLocal("invalid_rawrag_delete", "无效的模型标识。");
    }
    const spec = findLocalRawRagPresetById(presetId);
    if (spec) {
      await this.cancelPrepare(presetId);
      if (this.#slots[spec.role]?.presetId === presetId || this.#startInflight.get(spec.role)?.presetId === presetId) {
        await this.#stopSlot(spec.role, "deleted");
      }
      const targetDir = this.presetDir(presetId);
      const existed = existsSync(targetDir);
      await fs.rm(targetDir, { recursive: true, force: true });
      this.#setStatus(presetId, { state: "unprepared", totalBytes: spec.bytes });
      return { deleted: existed, isLegacy: false };
    }
    const targetDir = path.join(this.#cacheRoot, presetId);
    if (path.dirname(targetDir) !== this.#cacheRoot || presetId.startsWith(".prepare-")) {
      failLocal("invalid_rawrag_delete", "无效的旧版模型目录。");
    }
    let st;
    try { st = await fs.lstat(targetDir); } catch { return { deleted: false, isLegacy: true }; }
    if (!st.isDirectory() || st.isSymbolicLink()) failLocal("invalid_rawrag_delete", "无效的旧版模型目录。");
    await fs.rm(targetDir, { recursive: true, force: true });
    this.#opts.onStatus?.();
    return { deleted: true, isLegacy: true };
  }

  async deleteAllLegacyModels(): Promise<number> {
    let count = 0;
    for (const item of await this.listLegacyModels()) {
      if ((await this.deletePreset(item.id)).deleted) count += 1;
    }
    return count;
  }

  async #prepareImpl(spec: LocalRawRagPresetSpec, cancelSignal: AbortSignal): Promise<void> {
    if (!this.#opts.fetch) {
      const engine = this.getEngineInfo();
      if (!engine.available) failLocal("rawrag_engine_missing", engine.error ?? "未找到内置 GPU 推理引擎（llama-server）。");
    }
    await fs.mkdir(this.#cacheRoot, { recursive: true, mode: 0o700 });
    const targetDir = this.presetDir(spec.id);
    if (!await verifyPresetDir(targetDir, spec, true)) {
      if (process.env.VITEST && !this.#opts.fetch && !this.#opts.allowExternalDownloadInTest) {
        failLocal("rawrag_download_disabled", "测试环境已禁用外网下载本机模型。");
      }
      await downloadPresetToDir({
        cacheRoot: this.#cacheRoot,
        spec,
        targetDir,
        activePrepDirs: this.#activePrepDirs,
        lifeSignal: this.#life.signal,
        cancelSignal,
        customFetch: this.#opts.fetch,
        headerTimeoutMs: this.#opts.downloadHeaderTimeoutMs,
        stallTimeoutMs: this.#opts.downloadStallTimeoutMs,
        onProgress: (progress, downloadedBytes, totalBytes) => {
          this.#setStatus(spec.id, { state: "preparing", progress, downloadedBytes, totalBytes });
        },
      });
    }
    cancelSignal.throwIfAborted();
    this.#life.signal.throwIfAborted();
    this.#setStatus(spec.id, {
      state: "ready",
      progress: 100,
      downloadedBytes: spec.bytes,
      totalBytes: spec.bytes,
      ...(spec.dim ? { dim: spec.dim } : {}),
    });
  }

  #bumpSlotIdle(slot: RoleSlot): void {
    if (slot.idleTimer) clearTimeout(slot.idleTimer);
    slot.idleTimer = setTimeout(() => { void this.#stopSlot(slot.role, "idle"); }, this.#opts.idleTtlMs ?? IDLE_TTL_MS);
    slot.idleTimer.unref?.();
  }

  async #stopSlot(role: LocalRawRagRole, reason: string, preserveGen?: number): Promise<void> {
    if (preserveGen === undefined) {
      this.#slotGen[role] += 1;
      this.#startInflight.delete(role);
    } else {
      this.#slotGen[role] = Math.max(this.#slotGen[role], preserveGen);
    }
    const slot = this.#slots[role];
    this.#slots[role] = null;
    this.#spawningAbort[role]?.abort();
    this.#spawningAbort[role] = null;
    const spawning = this.#spawningChild[role];
    this.#spawningChild[role] = null;
    const q = this.#queues[role];
    q.activeController?.abort();
    q.activeController = null;
    const killChild = async (child: ChildProcess | undefined | null) => {
      if (!child || child.killed || child.exitCode !== null || child.signalCode !== null) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} resolve(); }, 2_000);
        timer.unref?.();
        child.once("exit", () => { clearTimeout(timer); resolve(); });
        try { child.kill("SIGTERM"); } catch { clearTimeout(timer); resolve(); }
      });
    };
    if (slot) {
      if (slot.idleTimer) clearTimeout(slot.idleTimer);
      slot.idleTimer = null;
      await killChild(slot.child);
    }
    if (spawning && spawning !== slot?.child) {
      await killChild(spawning);
    }
    const err = new LocalRawRagError("rawrag_worker_stopped", `本机推理进程已结束 (${reason})。`);
    for (const list of [q.interactive, q.background]) {
      while (list.length) {
        const entry = list.shift()!;
        if (entry.softTimer) clearTimeout(entry.softTimer);
        if (!entry.settled) { entry.settled = true; entry.reject(err); }
      }
    }
    this.#notifyRoleDrained(role);
  }

  #notifyRoleDrained(role: LocalRawRagRole): void {
    const q = this.#queues[role];
    if (q.active || q.interactive.length > 0 || q.background.length > 0) return;
    const waiters = q.drainResolvers;
    q.drainResolvers = [];
    for (const r of waiters) r();
  }

  #drainRole(role: LocalRawRagRole): Promise<void> {
    const q = this.#queues[role];
    if (!q.active && q.interactive.length === 0 && q.background.length === 0) return Promise.resolve();
    return new Promise<void>((resolve) => q.drainResolvers.push(resolve));
  }

  async #spawnRoleSlot(spec: LocalRawRagPresetSpec, gpuOffload: boolean, timeoutMs: number, expectedGen: number): Promise<RoleSlot> {
    if (this.#closed) failLocal("rawrag_closed", "本地 RawRAG 运行时已关闭。");
    if (expectedGen !== this.#slotGen[spec.role]) failLocal("rawrag_worker_stopped", "本机推理进程已结束 (cancelled)。");
    const modelPath = path.join(this.presetDir(spec.id), spec.localName);
    const port = await allocateLoopbackPort();
    if (this.#closed) failLocal("rawrag_closed", "本地 RawRAG 运行时已关闭。");
    if (expectedGen !== this.#slotGen[spec.role]) failLocal("rawrag_worker_stopped", "本机推理进程已结束 (cancelled)。");
    const apiKey = randomBytes(24).toString("hex");
    const baseArgs = [
      "--model", modelPath,
      "--host", "127.0.0.1",
      "--port", String(port),
      ...(spec.role === "embedding"
        ? ["--embedding", "--pooling", spec.pooling, "--embd-normalize", "2"]
        : ["--reranking", "--pooling", spec.pooling]),
      "--ctx-size", String(spec.ctxSize),
      "--batch-size", String(spec.ubatchSize),
      "--ubatch-size", String(spec.ubatchSize),
      "--parallel", "1",
      "--n-gpu-layers", gpuOffload ? "99" : "0",
      "--no-webui",
      "--no-agent",
    ];
    let exe: string;
    let args: string[];
    if (this.#opts.serverCommand?.length) {
      exe = this.#opts.serverCommand[0]!;
      args = [...this.#opts.serverCommand.slice(1), ...baseArgs];
    } else {
      const eng = this.getEngineInfo();
      if (!eng.available || !eng.binaryPath) failLocal("rawrag_engine_missing", eng.error ?? "未找到内置 GPU 推理引擎（llama-server）。");
      exe = eng.binaryPath;
      args = baseArgs;
    }

    const child = spawn(exe, args, { env: serverEnv(exe, apiKey), stdio: ["ignore", "ignore", "pipe"], shell: false, windowsHide: true });
    const healthAbort = new AbortController();
    this.#spawningChild[spec.role] = child;
    this.#spawningAbort[spec.role] = healthAbort;
    const clearSpawning = () => {
      if (this.#spawningChild[spec.role] === child) this.#spawningChild[spec.role] = null;
      if (this.#spawningAbort[spec.role] === healthAbort) this.#spawningAbort[spec.role] = null;
    };
    const stderrTail: string[] = [];
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      for (const line of chunk.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) { stderrTail.push(trimmed); if (stderrTail.length > 20) stderrTail.shift(); }
      }
    });
    let exited: { code: number | null; signal: NodeJS.Signals | null } | null = null;
    child.once("exit", (code, signal) => {
      exited = { code, signal };
      clearSpawning();
      if (this.#slots[spec.role]?.child === child) void this.#stopSlot(spec.role, `exit:${code ?? signal ?? "unknown"}`);
    });
    child.once("error", () => {
      exited = { code: -1, signal: null };
      clearSpawning();
      if (this.#slots[spec.role]?.child === child) void this.#stopSlot(spec.role, "spawn_error");
    });

    try {
      const deadline = Date.now() + Math.max(5_000, timeoutMs);
      const fetcher = this.#opts.localFetch ?? globalThis.fetch;
      while (Date.now() < deadline) {
        if (this.#closed) { try { child.kill("SIGKILL"); } catch {} failLocal("rawrag_closed", "本地 RawRAG 运行时已关闭。"); }
        if (expectedGen !== this.#slotGen[spec.role]) {
          try { child.kill("SIGKILL"); } catch {}
          failLocal("rawrag_worker_stopped", "本机推理进程已结束 (cancelled)。");
        }
        if (exited) {
          const detail = stderrTail.slice(-3).join(" | ");
          failLocal("rawrag_worker_stopped", detail ? `本机模型启动失败：${detail}` : "本机模型推理进程异常退出。");
        }
        let onHealthAbort: (() => void) | undefined;
        try {
          const abortWait = new Promise<never>((_, rej) => {
            onHealthAbort = () => rej(new Error("aborted"));
            if (healthAbort.signal.aborted) { onHealthAbort(); return; }
            healthAbort.signal.addEventListener("abort", onHealthAbort, { once: true });
          });
          const r = await Promise.race([
            fetcher(`http://127.0.0.1:${port}/health`, {
              headers: { Authorization: `Bearer ${apiKey}` },
              signal: AbortSignal.any([AbortSignal.timeout(1_500), healthAbort.signal]),
            }),
            abortWait,
          ]);
          if (this.#closed) { try { child.kill("SIGKILL"); } catch {} failLocal("rawrag_closed", "本地 RawRAG 运行时已关闭。"); }
          if (expectedGen !== this.#slotGen[spec.role]) {
            try { child.kill("SIGKILL"); } catch {}
            failLocal("rawrag_worker_stopped", "本机推理进程已结束 (cancelled)。");
          }
          if (r.ok) {
            const slot: RoleSlot = { role: spec.role, presetId: spec.id, spec, port, apiKey, child, gpuOffload, idleTimer: null, stderrTail };
            this.#slots[spec.role] = slot;
            this.#bumpSlotIdle(slot);
            return slot;
          }
          await r.body?.cancel().catch(() => {});
        } catch { /* still starting or aborted */ }
        finally {
          if (onHealthAbort) healthAbort.signal.removeEventListener("abort", onHealthAbort);
        }
        if (expectedGen !== this.#slotGen[spec.role]) {
          try { child.kill("SIGKILL"); } catch {}
          failLocal("rawrag_worker_stopped", "本机推理进程已结束 (cancelled)。");
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      try { child.kill("SIGKILL"); } catch {}
      failLocal("rawrag_worker_timeout", "本机 GPU 模型加载超时。");
    } finally {
      clearSpawning();
    }
  }

  async #ensureSlot(spec: LocalRawRagPresetSpec, timeoutMs = HARD_LOAD_WATCHDOG_MS): Promise<RoleSlot> {
    if (!await verifyPresetDir(this.presetDir(spec.id), spec, false)) {
      failLocal("rawrag_model_unprepared", "本机模型尚未下载，请先点击「下载模型」。");
    }
    const existing = this.#slots[spec.role];
    if (existing && existing.presetId === spec.id && !existing.child.killed && existing.child.exitCode === null && existing.child.signalCode === null) {
      this.#bumpSlotIdle(existing);
      return existing;
    }
    let inflight = this.#startInflight.get(spec.role);
    if (!inflight || inflight.presetId !== spec.id) {
      const myGen = ++this.#slotGen[spec.role];
      const promise = (async (): Promise<RoleSlot> => {
        if (this.#slots[spec.role] || this.#spawningChild[spec.role]) {
          await this.#stopSlot(spec.role, "switch_model", myGen);
        }
        if (myGen !== this.#slotGen[spec.role]) {
          failLocal("rawrag_worker_stopped", "本机推理进程已结束 (cancelled)。");
        }
        const otherRole: LocalRawRagRole = spec.role === "embedding" ? "rerank" : "embedding";
        const other = this.#slots[otherRole];
        if (other && os.totalmem() < LOW_RAM_BYTES && spec.bytes >= LARGE_MODEL_BYTES && other.spec.bytes >= LARGE_MODEL_BYTES) {
          await this.#stopSlot(otherRole, "memory_budget");
        }
        try {
          return await this.#spawnRoleSlot(spec, !this.#forceCpu, timeoutMs, myGen);
        } catch (err) {
          if (this.#forceCpu || this.#closed || myGen !== this.#slotGen[spec.role] || this.#opts.serverCommand) throw err;
          this.#forceCpu = true;
          return await this.#spawnRoleSlot(spec, false, timeoutMs, myGen);
        }
      })().finally(() => {
        if (this.#startInflight.get(spec.role)?.promise === promise) this.#startInflight.delete(spec.role);
      });
      inflight = { presetId: spec.id, promise };
      this.#startInflight.set(spec.role, inflight);
    }
    return inflight.promise;
  }

  #dequeueNext(role: LocalRawRagRole): QueuedTask<unknown> | undefined {
    const q = this.#queues[role];
    const prune = (list: QueuedTask<unknown>[]) => { while (list.length && (list[0]!.cancelled || list[0]!.settled)) list.shift(); return list.length > 0; };
    const hasInteractive = prune(q.interactive);
    const hasBackground = prune(q.background);
    if (hasInteractive && hasBackground && q.interactiveStreak >= MAX_CONSECUTIVE_INTERACTIVE) {
      q.interactiveStreak = 0;
      return q.background.shift();
    }
    if (hasInteractive) { q.interactiveStreak += 1; return q.interactive.shift(); }
    q.interactiveStreak = 0;
    return hasBackground ? q.background.shift() : undefined;
  }

  #pumpRole(role: LocalRawRagRole): void {
    const q = this.#queues[role];
    if (q.active || this.#closed) { this.#notifyRoleDrained(role); return; }
    const entry = this.#dequeueNext(role);
    if (!entry) { this.#notifyRoleDrained(role); return; }
    q.active = true;
    const ctrl = new AbortController();
    q.activeController = ctrl;
    const hardTimer = setTimeout(() => {
      ctrl.abort();
      if (!entry.settled) { entry.settled = true; entry.reject(new LocalRawRagError("rawrag_worker_timeout", "本机模型推理超时。")); }
      void this.#stopSlot(role, "timeout");
    }, entry.hardTimeoutMs);
    hardTimer.unref?.();

    void entry.run(ctrl.signal).then(
      (res) => {
        clearTimeout(hardTimer);
        if (entry.softTimer) clearTimeout(entry.softTimer);
        if (q.activeController === ctrl) q.activeController = null;
        q.active = false;
        if (!entry.settled) { entry.settled = true; entry.resolve(res); }
        else if (entry.cancelled) { try { entry.onLateResolve?.(res); } catch {} }
        this.#pumpRole(role);
      },
      (err) => {
        clearTimeout(hardTimer);
        if (entry.softTimer) clearTimeout(entry.softTimer);
        if (q.activeController === ctrl) q.activeController = null;
        q.active = false;
        if (!entry.settled) {
          entry.settled = true;
          // A withdrawn grant cancels this job. It does not mean the local
          // engine is broken, and must not trip the shared retry backoff.
          entry.reject(err instanceof LocalRawRagError || err instanceof KuloHttpError
            ? err
            : new LocalRawRagError("rawrag_worker_error", err instanceof Error ? err.message : "本机模型推理失败。"));
        }
        this.#pumpRole(role);
      },
    );
  }

  #enqueue<T>(
    role: LocalRawRagRole,
    run: (signal: AbortSignal) => Promise<T>,
    opts: { priority?: RpcPriority; hardTimeoutMs?: number; softTimeoutMs?: number; onLateResolve?: (v: T) => void } = {},
  ): Promise<T> {
    if (this.#closed) return Promise.reject(new LocalRawRagError("rawrag_closed", "本地 RawRAG 运行时已关闭。"));
    const priority: RpcPriority = opts.priority ?? "interactive";
    const hardTimeoutMs = Math.max(1_000, opts.hardTimeoutMs ?? HARD_RPC_WATCHDOG_MS);
    const q = this.#queues[role];
    return new Promise<T>((resolve, reject) => {
      const entry: QueuedTask<T> = {
        priority, hardTimeoutMs, cancelled: false, settled: false, run, resolve, reject, onLateResolve: opts.onLateResolve,
      };
      const list = priority === "interactive" ? q.interactive : q.background;
      if (opts.softTimeoutMs !== undefined && opts.softTimeoutMs > 0) {
        entry.softTimer = setTimeout(() => {
          entry.softTimer = undefined;
          if (entry.settled) return;
          entry.cancelled = true;
          entry.settled = true;
          const idx = list.indexOf(entry as QueuedTask<unknown>);
          if (idx >= 0) list.splice(idx, 1);
          reject(new LocalRawRagError("rawrag_caller_budget_exceeded", "本机模型推理超出调用预算。"));
          this.#notifyRoleDrained(role);
        }, Math.max(1, opts.softTimeoutMs));
        entry.softTimer.unref?.();
      }
      list.push(entry as QueuedTask<unknown>);
      this.#pumpRole(role);
    });
  }

  async #postLoopback(slot: RoleSlot, endpoint: string, body: unknown, signal: AbortSignal): Promise<Record<string, unknown>> {
    this.#bumpSlotIdle(slot);
    const fetcher = this.#opts.localFetch ?? globalThis.fetch;
    let res: Response;
    let text: string;
    try {
      res = await fetcher(`http://127.0.0.1:${slot.port}${endpoint}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${slot.apiKey}` },
        body: JSON.stringify(body),
        signal,
      });
      text = await res.text();
    } catch (err) {
      // Closing the socket and reporting a child exit arrive on different event sources.
      // Keep the queue parked until the exit handler can discard work for the dead slot.
      const stopped = () => this.#slots[slot.role] !== slot || slot.child.killed
        || slot.child.exitCode !== null || slot.child.signalCode !== null;
      if (!stopped() && !signal.aborted) {
        await new Promise<void>(resolve => {
          const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
          const timer = setTimeout(done, SOCKET_EXIT_GRACE_MS);
          signal.addEventListener("abort", done, { once: true });
        });
      }
      if (stopped()) failLocal("rawrag_worker_stopped", "本机推理进程已中断。");
      throw new LocalRawRagError("rawrag_worker_io", err instanceof Error ? err.message : "本机推理服务连接失败。");
    }
    if (!res.ok) failLocal("rawrag_worker_error", `本机推理服务返回异常 (HTTP ${res.status})${text ? `: ${text.slice(0, 160)}` : ""}`);
    try { return JSON.parse(text) as Record<string, unknown>; }
    catch { failLocal("rawrag_worker_error", "本机推理服务返回了无效 JSON。"); }
  }

  async embed(
    presetId: string,
    texts: readonly string[],
    inputType: "query" | "document",
    opts: { timeoutMs?: number; softTimeoutMs?: number; priority?: RpcPriority; onLateVectors?: (vecs: Float32Array[]) => void; authorize?: () => Promise<void> } = {},
  ): Promise<Float32Array[]> {
    const spec = findLocalRawRagPreset("embedding", presetId);
    if (!spec) failLocal("rawrag_unknown_preset", "未知的本机 Embedding 模型。");
    if (!texts.length) return [];
    const priority: RpcPriority = opts.priority ?? (inputType === "query" ? "interactive" : "background");
    const hardTimeoutMs = Math.max(HARD_RPC_WATCHDOG_MS, opts.timeoutMs ?? (inputType === "query" ? 20_000 : 45_000));
    const formatted = texts.map((t) => formatQwen3EmbedInput(String(t ?? "").slice(0, 4096), inputType));

    return this.#enqueue<Float32Array[]>(
      "embedding",
      async (signal) => {
        const slot = await this.#ensureSlot(spec);
        await opts.authorize?.();
        const json = await this.#postLoopback(slot, "/v1/embeddings", { input: formatted }, signal);
        const rows = Array.isArray(json.data) ? json.data as Array<{ index?: number; embedding?: number[] }> : null;
        if (!rows || rows.length !== formatted.length) failLocal("rawrag_worker_error", "本机向量推理返回数量不匹配。");
        const seen = new Set<number>();
        const out = new Array<Float32Array>(formatted.length);
        for (let pos = 0; pos < rows.length; pos += 1) {
          const item = rows[pos];
          const rawIdx = item && typeof item === "object" ? item.index : undefined;
          const idx = rawIdx === undefined ? pos : rawIdx;
          if (typeof idx !== "number" || !Number.isInteger(idx) || idx < 0 || idx >= formatted.length || seen.has(idx)) {
            failLocal("rawrag_worker_error", "本机向量推理返回索引无效或重复。");
          }
          if (!Array.isArray(item?.embedding)) failLocal("rawrag_worker_error", "本机向量推理返回无效向量。");
          const vec = normalizeAndTruncateVector(item.embedding, spec.dim);
          if (!vec) failLocal("rawrag_worker_error", "本机向量推理返回零向量。");
          seen.add(idx);
          out[idx] = vec;
        }
        return out;
      },
      {
        priority,
        hardTimeoutMs,
        ...(opts.softTimeoutMs !== undefined ? { softTimeoutMs: opts.softTimeoutMs } : {}),
        ...(opts.onLateVectors ? { onLateResolve: opts.onLateVectors } : {}),
      },
    );
  }

  async rerank(
    presetId: string,
    query: string,
    documents: readonly string[],
    opts: { topN?: number; timeoutMs?: number; softTimeoutMs?: number; priority?: RpcPriority; authorize?: () => Promise<void> } = {},
  ): Promise<RawRagRerankHit[]> {
    const spec = findLocalRawRagPreset("rerank", presetId);
    if (!spec) failLocal("rawrag_unknown_preset", "未知的本机 Rerank 模型。");
    if (!documents.length) return [];
    const hardTimeoutMs = Math.max(HARD_RPC_WATCHDOG_MS, opts.timeoutMs ?? 20_000);
    const trimmedQuery = String(query ?? "").slice(0, 1024);
    const trimmedDocs = documents.map((d) => String(d ?? "").slice(0, 3072));
    const topN = Math.max(1, Math.min(trimmedDocs.length, opts.topN ?? trimmedDocs.length));

    return this.#enqueue<RawRagRerankHit[]>(
      "rerank",
      async (signal) => {
        const slot = await this.#ensureSlot(spec);
        await opts.authorize?.();
        const json = await this.#postLoopback(slot, "/v1/rerank", { query: trimmedQuery, documents: trimmedDocs, top_n: topN }, signal);
        const rows = Array.isArray(json.results) ? json.results : Array.isArray(json.data) ? json.data : null;
        if (!rows) failLocal("rawrag_worker_error", "本机重排推理返回结果格式无效。");
        const seen = new Set<number>();
        const hits: RawRagRerankHit[] = [];
        for (const rawItem of rows) {
          const item = rawItem && typeof rawItem === "object"
            ? rawItem as { index?: unknown; relevance_score?: unknown; score?: unknown }
            : undefined;
          const index = item?.index;
          const rawScore = typeof item?.relevance_score === "number" ? item.relevance_score : item?.score;
          if (
            typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= trimmedDocs.length
            || seen.has(index) || typeof rawScore !== "number" || !Number.isFinite(rawScore)
          ) {
            continue;
          }
          seen.add(index);
          hits.push({ index, score: rawScore });
        }
        return hits.sort((a, b) => b.score - a.score || a.index - b.index).slice(0, topN);
      },
      {
        priority: opts.priority ?? "interactive",
        hardTimeoutMs,
        ...(opts.softTimeoutMs !== undefined ? { softTimeoutMs: opts.softTimeoutMs } : {}),
      },
    );
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#life.abort();
    for (const entry of this.#prepInflight.values()) entry.controller.abort();
    await Promise.all([this.#stopSlot("embedding", "close"), this.#stopSlot("rerank", "close")]);
    await Promise.all([this.#drainRole("embedding"), this.#drainRole("rerank")]);
    this.#prepInflight.clear();
  }
}
