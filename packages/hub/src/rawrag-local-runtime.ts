import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import type * as P from "@kulo/protocol";
import { l2Normalize } from "./builtin-memory-store.js";
import { hubFetch } from "./core/http-client.js";
import type { RawRagRerankHit } from "./rawrag-client.js";

export type LocalRawRagRole = "embedding" | "rerank";

export interface LocalRawRagPresetFile {
  remotePath: string;
  localName: string;
  bytes: number;
  sha256: string;
}

export interface LocalRawRagPresetSpec {
  id: string;
  role: LocalRawRagRole;
  label: string;
  sizeMb: number;
  dim?: number;
  mode: "e5" | "plain" | "xlmr-rerank";
  repo: string;
  rev: string;
  files: readonly LocalRawRagPresetFile[];
}

export const LOCAL_EMBEDDING_PRESETS: readonly LocalRawRagPresetSpec[] = [
  {
    id: "local-e5-small",
    role: "embedding",
    label: "multilingual-e5-small (int8)",
    sizeMb: 129,
    dim: 384,
    mode: "e5",
    repo: "Xenova/multilingual-e5-small",
    rev: "761b726dd34fb83930e26aab4e9ac3899aa1fa78",
    files: [
      {
        remotePath: "onnx/model_quantized.onnx",
        localName: "model_quantized.onnx",
        bytes: 118_308_185,
        sha256: "f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193",
      },
      {
        remotePath: "tokenizer.json",
        localName: "tokenizer.json",
        bytes: 17_082_730,
        sha256: "0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39",
      },
    ],
  },
];

export const LOCAL_RERANK_PRESETS: readonly LocalRawRagPresetSpec[] = [
  {
    id: "local-bge-reranker-base",
    role: "rerank",
    label: "bge-reranker-base (int8)",
    sizeMb: 282,
    mode: "xlmr-rerank",
    repo: "Xenova/bge-reranker-base",
    rev: "280bcc27a84e0b898c251e06fddb25171bd9b101",
    files: [
      {
        remotePath: "onnx/model_quantized.onnx",
        localName: "model_quantized.onnx",
        bytes: 279_301_077,
        sha256: "dd98f3e67837d23210a6b7550c08cced4f61845b940ac45be3565840a10f3244",
      },
      {
        remotePath: "tokenizer.json",
        localName: "tokenizer.json",
        bytes: 17_098_079,
        sha256: "48564c5c7d3fa64d85d95e65414a542385f88b0f128fd8d4163fd7a57f2be05c",
      },
    ],
  },
];

export const DEFAULT_LOCAL_EMBEDDING_PRESET = LOCAL_EMBEDDING_PRESETS[0]!.id;
export const DEFAULT_LOCAL_RERANK_PRESET = LOCAL_RERANK_PRESETS[0]!.id;

const ALL_PRESETS = new Map<string, LocalRawRagPresetSpec>(
  [...LOCAL_EMBEDDING_PRESETS, ...LOCAL_RERANK_PRESETS].map((p) => [p.id, p]),
);
const WORKER_FILE = fileURLToPath(new URL("../scripts/rawrag-model-worker.mjs", import.meta.url));
const IDLE_TTL_MS = 5 * 60_000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
const HARD_RPC_WATCHDOG_MS = 30_000;
const HARD_LOAD_WATCHDOG_MS = 60_000;
const MAX_CONSECUTIVE_INTERACTIVE = 5;

export function findLocalRawRagPreset(role: LocalRawRagRole, presetId?: string): LocalRawRagPresetSpec | undefined {
  if (!presetId) return undefined;
  const spec = ALL_PRESETS.get(presetId);
  return spec && spec.role === role ? spec : undefined;
}

export function isAllowedHfDownloadHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === "huggingface.co" || h.endsWith(".huggingface.co") || h.endsWith(".hf.co");
}

function childEnv(forceSingleThread = false): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { LANG: "C.UTF-8" };
  for (const k of ["PATH", "HOME", "SystemRoot", "SYSTEMROOT", "USERPROFILE", "TEMP", "TMP", "TMPDIR", "KULO_RAWRAG_WASM_THREADS"]) {
    if (process.env[k]) env[k] = process.env[k];
  }
  if (forceSingleThread && !env.KULO_RAWRAG_WASM_THREADS) {
    env.KULO_RAWRAG_WASM_THREADS = "1";
  }
  return env;
}

export class LocalRawRagError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "LocalRawRagError";
  }
}

function fail(code: string, msg: string): never {
  throw new LocalRawRagError(code, msg);
}

async function verifyPresetDir(dir: string, spec: LocalRawRagPresetSpec, verifySha: boolean): Promise<boolean> {
  for (const f of spec.files) {
    const abs = path.join(dir, f.localName);
    let st;
    try {
      st = await fs.lstat(abs);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw e;
    }
    if (!st.isFile() || st.isSymbolicLink() || st.size !== f.bytes) return false;
    if (verifySha) {
      const h = createHash("sha256");
      for await (const c of createReadStream(abs)) h.update(c as Buffer);
      if (h.digest("hex") !== f.sha256) return false;
    }
  }
  return true;
}

export interface LocalRawRagPresetStatus {
  state: "unprepared" | "preparing" | "ready" | "error";
  progress?: number;
  dim?: number;
  error?: string;
}

export interface LocalRawRagRuntimeOptions {
  stateDir: string;
  fetch?: typeof globalThis.fetch;
  allowExternalDownloadInTest?: boolean;
  onStatus?: () => void;
  workerScript?: string;
}

type RpcPriority = "interactive" | "background";

interface QueuedRpc {
  payload: Record<string, unknown>;
  priority: RpcPriority;
  hardTimeoutMs: number;
  softTimer?: ReturnType<typeof setTimeout>;
  cancelled: boolean;
  settled: boolean;
  resolve: (v: Record<string, unknown>) => void;
  reject: (e: Error) => void;
  onLateResolve?: (v: Record<string, unknown>) => void;
}

interface PendingRpc {
  entry: QueuedRpc;
  hardTimer: ReturnType<typeof setTimeout>;
}

export class LocalRawRagRuntime {
  readonly #opts: LocalRawRagRuntimeOptions;
  readonly #cacheRoot: string;
  readonly #life = new AbortController();
  readonly #interactiveQueue: QueuedRpc[] = [];
  readonly #backgroundQueue: QueuedRpc[] = [];
  readonly #statusMap = new Map<string, LocalRawRagPresetStatus>();
  readonly #prepInflight = new Map<string, Promise<void>>();
  readonly #loadInflight = new Map<LocalRawRagRole, { presetId: string; promise: Promise<{ dim?: number }> }>();
  #child: ChildProcess | null = null;
  #pending = new Map<number, PendingRpc>();
  #drainResolvers: Array<() => void> = [];
  #activeRpc = false;
  #interactiveStreak = 0;
  #forceSingleThread = false;
  #nextId = 1;
  #loadedRole = new Map<LocalRawRagRole, string>();
  #idleTimer: ReturnType<typeof setTimeout> | null = null;
  #closed = false;

  constructor(opts: LocalRawRagRuntimeOptions) {
    this.#opts = opts;
    this.#cacheRoot = path.join(path.resolve(opts.stateDir), "cache", "rawrag-models");
  }

  listPresets(): P.RawRagStateView["localPresets"] {
    return {
      embedding: LOCAL_EMBEDDING_PRESETS.map((p) => ({ id: p.id, label: p.label, sizeMb: p.sizeMb, dim: p.dim ?? 384 })),
      rerank: LOCAL_RERANK_PRESETS.map((p) => ({ id: p.id, label: p.label, sizeMb: p.sizeMb })),
    };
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
    if (ok) {
      const ready: LocalRawRagPresetStatus = { state: "ready", ...(spec.dim ? { dim: spec.dim } : {}) };
      this.#statusMap.set(presetId, ready);
      return ready;
    }
    const unp: LocalRawRagPresetStatus = { state: "unprepared" };
    this.#statusMap.set(presetId, unp);
    return unp;
  }

  #setStatus(presetId: string, next: LocalRawRagPresetStatus): void {
    const prev = this.#statusMap.get(presetId);
    if (prev?.state === next.state && prev?.progress === next.progress && prev?.error === next.error && prev?.dim === next.dim) return;
    this.#statusMap.set(presetId, next);
    this.#opts.onStatus?.();
  }

  prepare(role: LocalRawRagRole, presetId: string): Promise<void> {
    if (this.#closed) return Promise.reject(new LocalRawRagError("rawrag_closed", "本地 RawRAG 运行时已关闭。"));
    const spec = findLocalRawRagPreset(role, presetId);
    if (!spec) return Promise.reject(new LocalRawRagError("rawrag_unknown_preset", "未知的本机模型预设。"));
    const existing = this.#prepInflight.get(presetId);
    if (existing) return existing;
    const task = this.#prepareImpl(spec)
      .catch((err) => {
        if (!this.#closed) {
          const msg = err instanceof LocalRawRagError ? err.message : "本机离线模型准备失败，请重试。";
          this.#setStatus(presetId, { state: "error", error: msg });
        }
        throw err;
      })
      .finally(() => {
        if (this.#prepInflight.get(presetId) === task) this.#prepInflight.delete(presetId);
      });
    this.#prepInflight.set(presetId, task);
    return task;
  }

  async #prepareImpl(spec: LocalRawRagPresetSpec): Promise<void> {
    this.#setStatus(spec.id, { state: "preparing", progress: 0 });
    await fs.mkdir(this.#cacheRoot, { recursive: true, mode: 0o700 });
    const targetDir = this.presetDir(spec.id);
    if (!await verifyPresetDir(targetDir, spec, true)) {
      if (process.env.VITEST && !this.#opts.fetch && !this.#opts.allowExternalDownloadInTest) {
        fail("rawrag_download_disabled", "测试环境已禁用外网下载本机模型。");
      }
      await this.#downloadPreset(spec, targetDir);
    }
    this.#life.signal.throwIfAborted();
    this.#setStatus(spec.id, { state: "preparing", progress: 96 });
    const loaded = await this.#ensureLoaded(spec, 60_000);
    this.#life.signal.throwIfAborted();
    this.#setStatus(spec.id, { state: "ready", progress: 100, ...(loaded.dim ? { dim: loaded.dim } : spec.dim ? { dim: spec.dim } : {}) });
  }

  async #downloadPreset(spec: LocalRawRagPresetSpec, targetDir: string): Promise<void> {
    const tmpDir = await fs.mkdtemp(path.join(this.#cacheRoot, `.prepare-${spec.id}-`));
    const totalBytes = spec.files.reduce((sum, f) => sum + f.bytes, 0);
    let doneBytes = 0;
    try {
      for (const file of spec.files) {
        const dest = path.join(tmpDir, file.localName);
        await this.#downloadFile(
          `https://huggingface.co/${spec.repo}/resolve/${spec.rev}/${file.remotePath}`,
          dest,
          file.bytes,
          file.sha256,
          (delta) => {
            doneBytes += delta;
            this.#setStatus(spec.id, { state: "preparing", progress: Math.min(94, Math.floor((doneBytes / totalBytes) * 94)) });
          },
        );
      }
      if (!await verifyPresetDir(tmpDir, spec, true)) {
        fail("rawrag_model_checksum", "本机模型校验失败，请重试。");
      }
      await fs.rm(targetDir, { recursive: true, force: true });
      await fs.rename(tmpDir, targetDir);
    } catch (err) {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  async #downloadFile(
    rawUrl: string,
    destPath: string,
    expectedBytes: number,
    expectedSha256: string,
    onProgress: (deltaBytes: number) => void,
  ): Promise<void> {
    const sig = AbortSignal.any([this.#life.signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]);
    let url = new URL(rawUrl);
    let res: Response | undefined;
    for (let hop = 0; hop <= 5; hop++) {
      if (url.protocol !== "https:" || !isAllowedHfDownloadHost(url.hostname) || url.username || url.password) {
        fail("rawrag_download_origin", "本机模型下载来源不在安全白名单内。");
      }
      res = this.#opts.fetch
        ? await this.#opts.fetch(url, { signal: sig, redirect: "manual" })
        : await hubFetch(url, { signal: sig, redirect: "manual", timeoutMs: 0 });
      if (![301, 302, 303, 307, 308].includes(res.status)) break;
      const loc = res.headers.get("location");
      await res.body?.cancel().catch(() => {});
      if (!loc || hop === 5) fail("rawrag_download_redirect", "本机模型下载跳转失败。");
      url = new URL(loc, url);
    }
    if (!res?.ok || !res.body) {
      await res?.body?.cancel().catch(() => {});
      fail("rawrag_download_failed", "本机模型下载失败，请检查网络或代理设置后重试。");
    }
    const decl = res.headers.get("content-length");
    if (decl && Number(decl) !== expectedBytes) {
      await res.body.cancel().catch(() => {});
      fail("rawrag_download_size", "本机模型文件大小与预期不符。");
    }
    const out = await fs.open(destPath, "wx", 0o600);
    const reader = res.body.getReader();
    const hash = createHash("sha256");
    let written = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        sig.throwIfAborted();
        if (!value?.byteLength) continue;
        if ((written += value.byteLength) > expectedBytes) fail("rawrag_download_size", "本机模型超出预期大小上限。");
        hash.update(value);
        await out.writeFile(value);
        onProgress(value.byteLength);
      }
      if (written !== expectedBytes || hash.digest("hex") !== expectedSha256) {
        fail("rawrag_model_checksum", "本机模型 SHA-256 校验失败，请重试。");
      }
    } finally {
      await reader.cancel().catch(() => {});
      await out.close().catch(() => {});
    }
  }

  #bumpIdle(): void {
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    this.#idleTimer = setTimeout(() => {
      this.#killWorker("idle");
    }, IDLE_TTL_MS);
    this.#idleTimer.unref?.();
  }

  #notifyDrainedIfIdle(): void {
    if (this.#activeRpc || this.#interactiveQueue.length > 0 || this.#backgroundQueue.length > 0) return;
    const waiters = this.#drainResolvers;
    this.#drainResolvers = [];
    for (const resolve of waiters) resolve();
  }

  #drainRpcQueue(): Promise<void> {
    if (!this.#activeRpc && this.#interactiveQueue.length === 0 && this.#backgroundQueue.length === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => this.#drainResolvers.push(resolve));
  }

  #clearEntryTimers(entry: QueuedRpc): void {
    if (entry.softTimer) {
      clearTimeout(entry.softTimer);
      entry.softTimer = undefined;
    }
  }

  #killWorker(reason: string, opts: { preserveLoadInflight?: boolean } = {}): void {
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    this.#idleTimer = null;
    const child = this.#child;
    this.#child = null;
    this.#loadedRole.clear();
    if (!opts.preserveLoadInflight) this.#loadInflight.clear();
    if (child && !child.killed) {
      try { child.kill("SIGKILL"); } catch {}
    }
    const err = new LocalRawRagError("rawrag_worker_stopped", `本机推理进程已结束 (${reason})。`);
    const inflight = [...this.#pending.values()];
    this.#pending.clear();
    this.#activeRpc = false;
    for (const p of inflight) {
      clearTimeout(p.hardTimer);
      this.#clearEntryTimers(p.entry);
      if (!p.entry.settled) {
        p.entry.settled = true;
        p.entry.reject(err);
      }
    }
    for (const q of [this.#interactiveQueue, this.#backgroundQueue]) {
      for (let i = q.length - 1; i >= 0; i--) {
        const entry = q[i]!;
        if (!this.#closed && entry.payload.op === "load") continue;
        q.splice(i, 1);
        this.#clearEntryTimers(entry);
        if (!entry.settled) {
          entry.settled = true;
          entry.reject(err);
        }
      }
    }
    if (this.#closed) {
      this.#notifyDrainedIfIdle();
      return;
    }
    this.#pumpQueue();
  }

  #spawnWorker(): ChildProcess {
    if (this.#child && !this.#child.killed && this.#child.exitCode === null) return this.#child;
    const script = this.#opts.workerScript ?? WORKER_FILE;
    const child = spawn(process.execPath, [script], {
      env: childEnv(this.#forceSingleThread),
      stdio: ["pipe", "pipe", "ignore"],
      shell: false,
      windowsHide: true,
    });
    const rl = readline.createInterface({ input: child.stdout!, crlfDelay: Infinity });
    rl.on("line", (line) => {
      let msg: Record<string, unknown>;
      try { msg = JSON.parse(line) as Record<string, unknown>; } catch { return; }
      const id = typeof msg.id === "number" ? msg.id : -1;
      const pend = this.#pending.get(id);
      if (!pend) return;
      this.#pending.delete(id);
      clearTimeout(pend.hardTimer);
      this.#clearEntryTimers(pend.entry);
      this.#activeRpc = false;
      if (!pend.entry.settled) {
        pend.entry.settled = true;
        if (msg.ok === true) pend.entry.resolve(msg);
        else pend.entry.reject(new LocalRawRagError("rawrag_worker_error", typeof msg.error === "string" ? msg.error : "本机推理执行失败。"));
      } else if (pend.entry.cancelled && msg.ok === true) {
        try { pend.entry.onLateResolve?.(msg); } catch {}
      }
      this.#pumpQueue();
    });
    child.once("exit", () => {
      if (this.#child === child) this.#killWorker("exit");
    });
    child.once("error", () => {
      if (this.#child === child) this.#killWorker("error");
    });
    this.#child = child;
    this.#bumpIdle();
    return child;
  }

  #pruneDeadHead(q: QueuedRpc[]): boolean {
    while (q.length && (q[0]!.cancelled || q[0]!.settled)) q.shift();
    return q.length > 0;
  }

  #dequeueNext(): QueuedRpc | undefined {
    const hasInteractive = this.#pruneDeadHead(this.#interactiveQueue);
    const hasBackground = this.#pruneDeadHead(this.#backgroundQueue);
    if (hasInteractive && hasBackground && this.#interactiveStreak >= MAX_CONSECUTIVE_INTERACTIVE) {
      this.#interactiveStreak = 0;
      return this.#backgroundQueue.shift();
    }
    if (hasInteractive) {
      this.#interactiveStreak += 1;
      return this.#interactiveQueue.shift();
    }
    this.#interactiveStreak = 0;
    return hasBackground ? this.#backgroundQueue.shift() : undefined;
  }

  #pumpQueue(): void {
    if (this.#activeRpc || this.#closed) {
      this.#notifyDrainedIfIdle();
      return;
    }
    const entry = this.#dequeueNext();
    if (!entry) {
      this.#notifyDrainedIfIdle();
      return;
    }
    this.#activeRpc = true;
    const child = this.#spawnWorker();
    const id = this.#nextId++;
    this.#bumpIdle();
    const hardTimer = setTimeout(() => {
      this.#pending.delete(id);
      this.#clearEntryTimers(entry);
      if (!entry.settled) {
        entry.settled = true;
        entry.reject(new LocalRawRagError("rawrag_worker_timeout", "本机模型推理超时。"));
      }
      this.#killWorker("timeout");
    }, entry.hardTimeoutMs);
    hardTimer.unref?.();
    this.#pending.set(id, { entry, hardTimer });
    child.stdin!.write(JSON.stringify({ id, ...entry.payload }) + "\n", (err) => {
      if (!err || this.#pending.get(id)?.entry !== entry) return;
      clearTimeout(hardTimer);
      this.#pending.delete(id);
      this.#clearEntryTimers(entry);
      this.#activeRpc = false;
      if (!entry.settled) {
        entry.settled = true;
        entry.reject(new LocalRawRagError("rawrag_worker_io", "本机推理进程通信失败。"));
      }
      this.#pumpQueue();
    });
  }

  #rpc(
    payload: Record<string, unknown>,
    opts: {
      priority?: RpcPriority;
      hardTimeoutMs?: number;
      softTimeoutMs?: number;
      onLateResolve?: (v: Record<string, unknown>) => void;
    } = {},
  ): Promise<Record<string, unknown>> {
    if (this.#closed) return Promise.reject(new LocalRawRagError("rawrag_closed", "本地 RawRAG 运行时已关闭。"));
    const priority: RpcPriority = opts.priority ?? "interactive";
    const hardTimeoutMs = Math.max(1_000, opts.hardTimeoutMs ?? HARD_RPC_WATCHDOG_MS);
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const entry: QueuedRpc = {
        payload,
        priority,
        hardTimeoutMs,
        cancelled: false,
        settled: false,
        resolve,
        reject,
        onLateResolve: opts.onLateResolve,
      };
      const queue = priority === "interactive" ? this.#interactiveQueue : this.#backgroundQueue;
      if (opts.softTimeoutMs !== undefined && opts.softTimeoutMs > 0) {
        entry.softTimer = setTimeout(() => {
          entry.softTimer = undefined;
          if (entry.settled) return;
          entry.cancelled = true;
          entry.settled = true;
          const idx = queue.indexOf(entry);
          if (idx >= 0) queue.splice(idx, 1);
          reject(new LocalRawRagError("rawrag_caller_budget_exceeded", "本机模型推理超出调用预算。"));
          this.#notifyDrainedIfIdle();
        }, Math.max(1, opts.softTimeoutMs));
        entry.softTimer.unref?.();
      }
      queue.push(entry);
      this.#pumpQueue();
    });
  }

  async #ensureLoaded(
    spec: LocalRawRagPresetSpec,
    timeoutMs = HARD_LOAD_WATCHDOG_MS,
    opts: { softTimeoutMs?: number; priority?: RpcPriority } = {},
  ): Promise<{ dim?: number }> {
    const dir = this.presetDir(spec.id);
    if (!await verifyPresetDir(dir, spec, false)) {
      fail("rawrag_model_unprepared", "本机离线模型尚未准备，请先点击「准备模型」。");
    }
    if (this.#loadedRole.get(spec.role) === spec.id && this.#child && this.#child.exitCode === null) {
      return { dim: spec.dim };
    }
    let inflight = this.#loadInflight.get(spec.role);
    if (!inflight || inflight.presetId !== spec.id) {
      const hardTimeoutMs = Math.max(HARD_LOAD_WATCHDOG_MS, timeoutMs);
      const runLoad = async (): Promise<{ dim?: number }> => {
        const doLoad = () => this.#rpc(
          { op: "load", role: spec.role, dir, mode: spec.mode },
          { priority: "interactive", hardTimeoutMs },
        );
        let res: Record<string, unknown>;
        try {
          res = await doLoad();
        } catch (err) {
          // onnxruntime-web permanently caches a failed threaded WASM init promise in-process;
          // respawn a clean single-thread worker once when not explicitly pinned via env.
          const retryable = !this.#closed && !this.#forceSingleThread && !process.env.KULO_RAWRAG_WASM_THREADS
            && err instanceof LocalRawRagError
            && (err.code === "rawrag_worker_error" || err.code === "rawrag_worker_stopped");
          if (!retryable) throw err;
          this.#forceSingleThread = true;
          this.#killWorker("wasm_single_thread_fallback", { preserveLoadInflight: true });
          res = await doLoad();
        }
        this.#loadedRole.set(spec.role, spec.id);
        return { dim: typeof res.dim === "number" && res.dim > 0 ? res.dim : spec.dim };
      };
      const loadPromise = runLoad().finally(() => {
        if (this.#loadInflight.get(spec.role)?.promise === loadPromise) {
          this.#loadInflight.delete(spec.role);
        }
      });
      // Prevent unhandled rejection when a soft caller budget aborts waiting while load continues warming.
      loadPromise.catch(() => {});
      inflight = { presetId: spec.id, promise: loadPromise };
      this.#loadInflight.set(spec.role, inflight);
    }
    if (opts.softTimeoutMs === undefined) return inflight.promise;
    return new Promise<{ dim?: number }>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new LocalRawRagError("rawrag_caller_budget_exceeded", "本机模型加载超出调用预算。"));
      }, Math.max(1, opts.softTimeoutMs!));
      timer.unref?.();
      inflight!.promise.then(
        (val) => { clearTimeout(timer); resolve(val); },
        (err) => { clearTimeout(timer); reject(err); },
      );
    });
  }

  #normalizeVectors(rawVecs: unknown, expectedCount: number): Float32Array[] {
    if (!Array.isArray(rawVecs) || rawVecs.length !== expectedCount) {
      fail("rawrag_invalid_vector", "本机 Embedding 返回结果数量不匹配。");
    }
    return rawVecs.map((v) => {
      if (!Array.isArray(v) || !v.length) fail("rawrag_invalid_vector", "本机 Embedding 返回空向量。");
      const norm = l2Normalize(Float32Array.from(v as number[]));
      if (!norm) fail("rawrag_invalid_vector", "本机 Embedding 返回零向量。");
      return norm;
    });
  }

  async embed(
    presetId: string,
    texts: readonly string[],
    inputType: "query" | "document",
    opts: {
      timeoutMs?: number;
      softTimeoutMs?: number;
      priority?: RpcPriority;
      maxLen?: number;
      onLateVectors?: (vecs: Float32Array[]) => void;
    } = {},
  ): Promise<Float32Array[]> {
    if (!texts.length) return [];
    const spec = findLocalRawRagPreset("embedding", presetId);
    if (!spec) fail("rawrag_unknown_preset", "未知的本机 Embedding 预设。");
    const priority: RpcPriority = opts.priority ?? (inputType === "query" ? "interactive" : "background");
    const t0 = Date.now();
    await this.#ensureLoaded(spec, HARD_LOAD_WATCHDOG_MS, {
      priority,
      softTimeoutMs: opts.softTimeoutMs,
    });
    const remainingSoft = opts.softTimeoutMs !== undefined
      ? opts.softTimeoutMs - (Date.now() - t0)
      : undefined;
    if (remainingSoft !== undefined && remainingSoft <= 0) {
      fail("rawrag_caller_budget_exceeded", "本机模型推理超出调用预算。");
    }
    const payload: Record<string, unknown> = { op: "embed", texts: [...texts], inputType };
    if (opts.maxLen !== undefined) payload.maxLen = opts.maxLen;
    const hardTimeoutMs = opts.softTimeoutMs !== undefined
      ? Math.max(HARD_RPC_WATCHDOG_MS, opts.timeoutMs ?? HARD_RPC_WATCHDOG_MS)
      : (opts.timeoutMs ?? HARD_RPC_WATCHDOG_MS);
    const res = await this.#rpc(payload, {
      priority,
      hardTimeoutMs,
      softTimeoutMs: remainingSoft,
      onLateResolve: opts.onLateVectors
        ? (msg) => {
            try {
              const vecs = this.#normalizeVectors(msg.vectors, texts.length);
              opts.onLateVectors?.(vecs);
            } catch {}
          }
        : undefined,
    });
    return this.#normalizeVectors(res.vectors, texts.length);
  }

  async rerank(
    presetId: string,
    query: string,
    documents: readonly string[],
    opts: { topN?: number; timeoutMs?: number; softTimeoutMs?: number; maxLen?: number } = {},
  ): Promise<RawRagRerankHit[]> {
    if (!documents.length) return [];
    const spec = findLocalRawRagPreset("rerank", presetId);
    if (!spec) fail("rawrag_unknown_preset", "未知的本机 Rerank 预设。");
    const t0 = Date.now();
    await this.#ensureLoaded(spec, HARD_LOAD_WATCHDOG_MS, {
      priority: "interactive",
      softTimeoutMs: opts.softTimeoutMs,
    });
    const remainingSoft = opts.softTimeoutMs !== undefined
      ? opts.softTimeoutMs - (Date.now() - t0)
      : undefined;
    if (remainingSoft !== undefined && remainingSoft <= 0) {
      fail("rawrag_caller_budget_exceeded", "本机模型推理超出调用预算。");
    }
    const payload: Record<string, unknown> = { op: "rerank", query, documents: [...documents] };
    if (opts.maxLen !== undefined) payload.maxLen = opts.maxLen;
    const hardTimeoutMs = opts.softTimeoutMs !== undefined
      ? Math.max(HARD_RPC_WATCHDOG_MS, opts.timeoutMs ?? HARD_RPC_WATCHDOG_MS)
      : (opts.timeoutMs ?? HARD_RPC_WATCHDOG_MS);
    const res = await this.#rpc(payload, {
      priority: "interactive",
      hardTimeoutMs,
      softTimeoutMs: remainingSoft,
    });
    const scores = res.scores;
    if (!Array.isArray(scores) || scores.length !== documents.length) {
      fail("rawrag_invalid_rerank", "本机 Rerank 返回结果数量不匹配。");
    }
    const topN = Math.min(documents.length, Math.max(1, opts.topN ?? documents.length));
    return scores
      .map((s, index) => ({ index, score: typeof s === "number" && Number.isFinite(s) ? s : 0 }))
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .slice(0, topN);
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#life.abort();
    this.#killWorker("close");
    await this.#drainRpcQueue().catch(() => {});
  }
}
