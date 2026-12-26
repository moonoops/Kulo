import { createHash } from "node:crypto";
import { setImmediate as yieldToChat } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import type { HistorySourceAccess } from "./authorized-history-access.js";
import type { AuthorizedHistoryIndex, HistoryCandidate, PendingHistoryChunk } from "./authorized-history-index.js";
import type { BuiltinMemoryRecallHit, BuiltinMemoryStore } from "./builtin-memory-store.js";
import { KuloHttpError } from "./core/errors.js";
import { SerialQueue } from "./core/json-store.js";
import { compact } from "./core/validation.js";
import { verifyPresetDir } from "./rawrag-local-cache.js";
import { calibrateLocalSleep, localEmbeddingProfile, type SleepCalibration } from "./rawrag-local-presets.js";
export type { SleepCalibration } from "./rawrag-local-presets.js";
import {
  embedWithProvider, rerankWithProvider, RawRagClientError, type RawRagRerankHit, type ResolvedRawRagProviderModel,
} from "./rawrag-client.js";
import {
  DEFAULT_LOCAL_EMBEDDING_PRESET, DEFAULT_LOCAL_RERANK_PRESET,
  findLocalRawRagPreset, findLocalRawRagPresetById, LocalRawRagError, LocalRawRagRuntime,
} from "./rawrag-local-runtime.js";
import {
  detectEmbeddingProfile, diversifyByGroup, formatDocForRerank, formatMemoryForRerank, fuseRerankAndRrf,
  rankMemoryRerankHits, resolveVectorFloor, resolveVectorRelativeDrop, type RawRagEmbeddingProfile,
} from "./rawrag-ranking.js";
import { BuiltinMemoryDoc, type BuiltinMemoryDocState } from "./summary-source-doc.js";

const DEFAULT_CFG: P.RawRagConfig = {
  enabled: false,
  revision: 1,
  embedding: { source: "local", presetId: DEFAULT_LOCAL_EMBEDDING_PRESET },
  rerank: { source: "local", presetId: DEFAULT_LOCAL_RERANK_PRESET },
};

const QUERY_CACHE_MAX = 64;
const LOCAL_INDEX_BATCH = 4;
const PROVIDER_INDEX_BATCH = 16;
const BACKOFF_MS = [30_000, 120_000, 300_000] as const;

const isNonBreakerLocalError = (err: unknown): boolean =>
  (err instanceof KuloHttpError && err.code === "history_access_changed")
  || (err instanceof LocalRawRagError
  && (err.code === "rawrag_model_unprepared" || err.code === "rawrag_caller_budget_exceeded"));

export class RawRagError extends KuloHttpError {
  constructor(status: number, code: string, message: string) {
    super(status, code, message);
    this.name = "RawRagError";
  }
}

const fail = (status: number, code: string, msg: string): never => {
  throw new RawRagError(status, code, msg);
};

interface BreakerState {
  failures: number;
  pausedUntil: number;
  authBlocked: boolean;
  lastError?: string;
}

export interface RawRagServiceDeps {
  stateDir: string;
  getHarness: () => Harness;
  store: BuiltinMemoryStore;
  historyIndex: AuthorizedHistoryIndex;
  authorizeHistoryIndex?: (chunks: readonly PendingHistoryChunk[]) => Promise<void>;
  redact: (text: string) => string;
  isMemoryActive: () => boolean;
  isPaused?: () => boolean;
  getClearEpoch: () => number;
  resolveProviderModel?: (providerId: string, modelId: string) => Promise<ResolvedRawRagProviderModel | undefined>;
  localRuntime?: LocalRawRagRuntime;
  fetch?: typeof globalThis.fetch;
  onStatusChanged?: () => void;
  now?: () => number;
}

export interface RawRagHistoryCandidateInput {
  sources: readonly HistorySourceAccess[];
  query: string;
  ftsHits: ReadonlyArray<HistoryCandidate & { position?: number; role?: "user" | "assistant"; created?: number }>;
  mode: "evidence" | "search";
  limit: number;
  role: "user" | "assistant" | "all";
  after?: number;
  before?: number;
  excluded?: ReadonlySet<number>;
  expired?: () => boolean;
  accessKey?: string;
  authorize?: (candidates?: readonly (HistoryCandidate & { windowEids?: number[] })[]) => Promise<void>;
  diversify?: boolean;
}

export function computeRawRagModelKey(ref: P.RawRagModelRef | undefined): string | undefined {
  if (!ref) return undefined;
  // The v1 preset-only key cannot attest to an artifact or preprocessing revision.
  const profile = ref.source === "local" ? localEmbeddingProfile(ref.presetId) : undefined;
  const raw = profile ? JSON.stringify(profile) : ref.source === "local"
    ? (ref.presetId ? `local:${ref.presetId}:v1` : "")
    : (ref.providerId && ref.modelId ? `provider:${ref.providerId}:${ref.modelId}:v1` : "");
  if (!raw) return undefined;
  return "rr:" + createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

function normalizeRef(raw: unknown, role: "embedding" | "rerank", allowNull: boolean): P.RawRagModelRef | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) {
    if (allowNull) return null;
    return undefined;
  }
  if (typeof raw !== "object") fail(400, "invalid_rawrag_model", "模型配置格式无效。");
  const r = raw as Record<string, unknown>;
  const source = r.source;
  if (source !== "local" && source !== "provider") fail(400, "invalid_rawrag_model", "模型来源必须为 local 或 provider。");
  if (source === "local") {
    const presetId = typeof r.presetId === "string" ? r.presetId.trim() : "";
    if (!findLocalRawRagPreset(role, presetId)) fail(400, "invalid_rawrag_preset", `未知的本机 ${role === "embedding" ? "Embedding" : "Rerank"} 预设模型。`);
    return { source: "local", presetId };
  }
  const providerId = typeof r.providerId === "string" ? r.providerId.trim() : "";
  const modelId = typeof r.modelId === "string" ? r.modelId.trim() : "";
  if (!providerId || !modelId || providerId.length > 120 || modelId.length > 200) {
    fail(400, "invalid_rawrag_model", "请选择有效的服务商与模型。");
  }
  return { source: "provider", providerId, modelId };
}

function cloneConfig(raw?: P.RawRagConfig): P.RawRagConfig {
  if (!raw) return { ...DEFAULT_CFG, embedding: { ...DEFAULT_CFG.embedding! }, rerank: { ...DEFAULT_CFG.rerank! } };
  let embedding = raw.embedding ? { ...raw.embedding } : undefined;
  if (embedding?.source === "local" && !findLocalRawRagPreset("embedding", embedding.presetId)) {
    embedding = { source: "local", presetId: DEFAULT_LOCAL_EMBEDDING_PRESET };
  }
  let rerank: P.RawRagModelRef | null | undefined = raw.rerank === null ? null : raw.rerank ? { ...raw.rerank } : undefined;
  if (rerank && rerank.source === "local" && !findLocalRawRagPreset("rerank", rerank.presetId)) {
    rerank = { source: "local", presetId: DEFAULT_LOCAL_RERANK_PRESET };
  }
  return {
    enabled: Boolean(raw.enabled),
    revision: Number.isSafeInteger(raw.revision) && raw.revision >= 1 ? raw.revision : 1,
    ...(embedding ? { embedding } : {}),
    ...(rerank === null ? { rerank: null } : rerank ? { rerank } : {}),
  };
}

export class RawRagService {
  readonly #d: RawRagServiceDeps;
  readonly local: LocalRawRagRuntime;
  readonly #indexQueue = new SerialQueue();
  readonly #queryCache = new Map<string, Float32Array>();
  readonly #breakers: Record<"embedding" | "rerank", BreakerState> = {
    embedding: { failures: 0, pausedUntil: 0, authBlocked: false },
    rerank: { failures: 0, pausedUntil: 0, authBlocked: false },
  };
  #cfg: P.RawRagConfig = cloneConfig();
  #indexTimer: ReturnType<typeof setTimeout> | null = null;
  #indexing = false;
  #closed = false;

  constructor(deps: RawRagServiceDeps) {
    this.#d = deps;
    this.local = deps.localRuntime ?? new LocalRawRagRuntime({
      stateDir: deps.stateDir,
      fetch: deps.fetch,
      onStatus: () => deps.onStatusChanged?.(),
    });
  }

  #now = () => this.#d.now?.() ?? Date.now();
  #sanitize = (raw: string) => P.redactSensitiveText(this.#d.redact(raw)).replace(/\s+/g, " ").trim();
  #activeModelKey = () => (this.#cfg.enabled ? computeRawRagModelKey(this.#cfg.embedding) : undefined);

  #guard(authorize?: () => Promise<void>) {
    const revision = this.#cfg.revision, epoch = this.#d.getClearEpoch();
    return async () => {
      await authorize?.();
      if (!this.isEnabled() || revision !== this.#cfg.revision || epoch !== this.#d.getClearEpoch()) {
        throw new KuloHttpError(403, "history_access_changed", "记忆权限或检索模型已变更。");
      }
    };
  }

  isEnabled(): boolean {
    return !this.#closed && this.#d.isMemoryActive() && !this.#d.isPaused?.() && this.#cfg.enabled && Boolean(this.#cfg.embedding);
  }

  hasRerank(): boolean {
    return Boolean(this.#cfg.rerank && !this.#isBreakerOpen("rerank"));
  }

  readonly #sleepThresholds = new Map<string, number>();
  async sleepCalibration(idle: () => boolean): Promise<SleepCalibration | undefined> {
    const { embedding: ref, revision } = this.#cfg, modelKey = this.#activeModelKey();
    if (!modelKey || ref?.source !== "local") return;
    const spec = findLocalRawRagPreset("embedding", ref.presetId), profile = localEmbeddingProfile(ref.presetId);
    const allowed = () => idle() && this.isEnabled() && this.#cfg.revision === revision && !this.#isBreakerOpen("embedding");
    if (!spec || !profile || !allowed()) return;
    try {
      const status = await this.local.getStatus("embedding", spec.id);
      if (status.state !== "ready" || status.dim !== profile.dimensions || !allowed()) return;
      let threshold = this.#sleepThresholds.get(modelKey);
      if (threshold === undefined) {
        if (!await verifyPresetDir(this.local.presetDir(spec.id), spec, true, allowed)) return;
        const authorize = this.#guard(async () => {
          if (!allowed()) throw new KuloHttpError(409, "sleep_interrupted", "记忆维护已暂停。");
        });
        threshold = await calibrateLocalSleep(profile.dimensions, texts =>
          this.local.embed(spec.id, texts, "document", { priority: "background", authorize }), allowed);
        if (threshold === undefined || !allowed()) return;
        this.#sleepThresholds.set(modelKey, threshold);
      }
      return { modelKey, profile, threshold };
    } catch {
      if (allowed()) console.warn("[KuloBuiltinMemory] Local embedding calibration unavailable. Skipping semantic synthesis.");
    }
  }

  #embeddingProfile(): RawRagEmbeddingProfile {
    const ref = this.#cfg.embedding;
    if (!ref) return "generic";
    if (ref.source === "local") {
      const preset = findLocalRawRagPreset("embedding", ref.presetId);
      return detectEmbeddingProfile({ presetMode: preset?.mode, modelId: preset?.id });
    }
    return detectEmbeddingProfile({ modelId: ref.modelId });
  }

  getVectorFilter(hasRerank = this.hasRerank()): { minCosine: number; relativeDrop: number } {
    const profile = this.#embeddingProfile();
    return {
      minCosine: resolveVectorFloor(profile, hasRerank),
      relativeDrop: resolveVectorRelativeDrop(profile, hasRerank),
    };
  }

  #cacheQueryVector(cacheKey: string, vec: Float32Array): void {
    this.#queryCache.set(cacheKey, vec);
    if (this.#queryCache.size > QUERY_CACHE_MAX) this.#queryCache.delete(this.#queryCache.keys().next().value!);
  }

  #resetBreaker(role: "embedding" | "rerank"): void {
    this.#breakers[role] = { failures: 0, pausedUntil: 0, authBlocked: false };
  }

  #isBreakerOpen(role: "embedding" | "rerank"): boolean {
    const b = this.#breakers[role];
    return b.authBlocked || (b.pausedUntil > 0 && this.#now() < b.pausedUntil);
  }

  #recordFailure(role: "embedding" | "rerank", err: unknown): void {
    const b = this.#breakers[role];
    const msg = err instanceof Error ? this.#d.redact(err.message) : "模型请求失败。";
    b.lastError = msg;
    if (err instanceof RawRagClientError && !err.retryable && (err.status === 401 || err.status === 403 || err.status === 400)) {
      b.authBlocked = true;
      b.failures += 1;
      return;
    }
    b.failures += 1;
    const delay = BACKOFF_MS[Math.min(b.failures - 1, BACKOFF_MS.length - 1)]!;
    b.pausedUntil = this.#now() + delay;
  }

  #recordSuccess(role: "embedding" | "rerank"): void {
    const b = this.#breakers[role];
    if (b.failures > 0 || b.authBlocked || b.lastError) this.#resetBreaker(role);
  }

  onProvidersChanged(): void {
    this.#resetBreaker("embedding");
    this.#resetBreaker("rerank");
    if (this.isEnabled()) this.scheduleIndexing();
  }

  onMemoryCleared(): void {
    this.#queryCache.clear();
  }

  async start(ctx: Context = BG): Promise<void> {
    if (this.#closed) return;
    const doc = await this.#d.getHarness().snapshot(BuiltinMemoryDoc, ctx).catch(() => undefined);
    this.#cfg = cloneConfig((doc as BuiltinMemoryDocState | undefined)?.rawRag);
    if (this.isEnabled()) this.scheduleIndexing();
  }

  async close(): Promise<void> {
    this.#closed = true;
    if (this.#indexTimer) clearTimeout(this.#indexTimer);
    this.#indexTimer = null;
    await this.#indexQueue.drain().catch(() => {});
    await this.local.close().catch(() => {});
    this.#queryCache.clear();
  }

  async #resolveRef(role: "embedding" | "rerank", ref: P.RawRagModelRef | null | undefined): Promise<
    | { kind: "disabled" }
    | { kind: "local"; presetId: string }
    | { kind: "provider"; conn: ResolvedRawRagProviderModel }
    | { kind: "error"; message: string }
  > {
    if (!ref) return { kind: "disabled" };
    if (ref.source === "local") {
      const preset = findLocalRawRagPreset(role, ref.presetId);
      return preset ? { kind: "local", presetId: preset.id } : { kind: "error", message: "所选本机预设模型不可用。" };
    }
    if (!ref.providerId || !ref.modelId) return { kind: "error", message: "未指定服务商或模型。" };
    const conn = await this.#d.resolveProviderModel?.(ref.providerId, ref.modelId).catch(() => undefined);
    if (!conn) return { kind: "error", message: "所选模型已移除或未在「模型 & 订阅」中配置。" };
    const purpose = P.inferModelPurpose(conn.model ?? { id: conn.modelId });
    if (purpose !== role) {
      return { kind: "error", message: role === "embedding" ? "所选模型不是 Embedding 模型。" : "所选模型不是 Rerank 模型。" };
    }
    if (conn.authMode !== "none" && !conn.apiKey) {
      return { kind: "error", message: "所选模型的服务密钥缺失或已失效，请在「模型 & 订阅」检查凭据。" };
    }
    return { kind: "provider", conn };
  }

  async #inspectModelState<S extends P.RawRagEmbeddingState | P.RawRagRerankState>(
    role: "embedding" | "rerank",
    ref: P.RawRagModelRef | null | undefined,
  ): Promise<P.RawRagModelRuntimeStatus<S>> {
    if (!ref) return { state: (role === "embedding" ? "unconfigured" : "disabled") as S };
    const resolved = await this.#resolveRef(role, ref);
    if (resolved.kind === "error") return { state: "error" as S, error: resolved.message };
    if (resolved.kind === "local") {
      const st = await this.local.getStatus(role, resolved.presetId);
      const errMsg = st.error ?? (this.#breakers[role].lastError && st.state === "ready" ? this.#breakers[role].lastError : undefined);
      return {
        state: st.state as S,
        ...(st.progress !== undefined ? { progress: st.progress } : {}),
        ...(st.downloadedBytes !== undefined ? { downloadedBytes: st.downloadedBytes } : {}),
        ...(st.totalBytes !== undefined ? { totalBytes: st.totalBytes } : {}),
        ...(st.dim !== undefined ? { dim: st.dim } : {}),
        ...(errMsg ? { error: errMsg } : {}),
      };
    }
    const b = this.#breakers[role];
    if (b.authBlocked) return { state: "error" as S, error: b.lastError ?? "模型服务鉴权失败。" };
    return { state: "ready" as S, ...(b.pausedUntil > this.#now() && b.lastError ? { error: b.lastError } : {}) };
  }

  async getStateView(ctx: Context = BG): Promise<P.RawRagStateView> {
    const doc = await this.#d.getHarness().snapshot(BuiltinMemoryDoc, ctx).catch(() => undefined);
    this.#cfg = cloneConfig((doc as BuiltinMemoryDocState | undefined)?.rawRag);
    const [embedding, rerank, localPresets, legacyModels] = await Promise.all([
      this.#inspectModelState<P.RawRagEmbeddingState>("embedding", this.#cfg.embedding),
      this.#inspectModelState<P.RawRagRerankState>("rerank", this.#cfg.rerank),
      this.local.listPresetsWithStatus(),
      this.local.listLegacyModels(),
    ]);
    const engInfo = this.local.getEngineInfo();
    const engine: P.RawRagEngineStatus = compact({
      available: engInfo.available,
      backend: engInfo.backend,
      tag: engInfo.tag,
      error: engInfo.error,
    });
    const usesLocalEmb = this.#cfg.embedding?.source === "local";
    const usesLocalRerank = this.#cfg.rerank?.source === "local";
    const modelKey = this.#activeModelKey();
    const histStats = this.#d.historyIndex.vectorStats(modelKey);
    const memStats = await this.#d.store.getEmbeddingStats(modelKey).catch(() => ({ totalMemories: 0, indexedMemories: 0 }));
    const embeddingReady = embedding.state === "ready" && (!usesLocalEmb || engine.available) && !this.#isBreakerOpen("embedding");
    const active = this.isEnabled() && embeddingReady;
    const degradedReason = !this.#cfg.enabled ? undefined
      : !this.#d.isMemoryActive() ? "内置记忆未启用"
      : usesLocalEmb && !engine.available ? (engine.error ?? "内置 GPU 推理引擎不可用，当前使用全文检索")
      : embedding.state === "unprepared" ? "下载本机 Embedding 模型后启用向量检索，当前使用全文检索"
      : embedding.state === "preparing" ? "正在下载本机 Embedding 模型，当前使用全文检索"
      : embedding.state === "error" || this.#isBreakerOpen("embedding") ? (embedding.error ?? this.#breakers.embedding.lastError ?? "Embedding 服务不可用，当前使用全文检索")
      : usesLocalRerank && !engine.available ? (engine.error ?? "内置 GPU 推理引擎不可用，当前仅使用向量与全文混合检索")
      : rerank.state === "unprepared" ? "下载本机 Rerank 模型后启用精排，当前使用向量与全文混合检索"
      : rerank.state === "preparing" ? "正在下载本机 Rerank 模型，当前使用向量与全文混合检索"
      : rerank.state === "error" || this.#isBreakerOpen("rerank") ? (rerank.error ?? this.#breakers.rerank.lastError ?? "Rerank 服务不可用，当前使用向量与全文混合检索")
      : undefined;

    return {
      config: cloneConfig(this.#cfg),
      status: compact({
        active,
        degradedReason,
        engine,
        embedding,
        rerank,
        indexing: compact({
          pending: active && (this.#indexing || Boolean(this.#indexTimer) || histStats.indexedChunks < histStats.totalChunks || memStats.indexedMemories < memStats.totalMemories),
          indexedChunks: histStats.indexedChunks,
          totalChunks: histStats.totalChunks,
          indexedMemories: memStats.indexedMemories,
          totalMemories: memStats.totalMemories,
          modelKey,
        }),
      }),
      localPresets,
      legacyModels,
    };
  }

  async updateConfig(input: P.RawRagUpdateRequest, ctx: Context = BG): Promise<P.RawRagStateView> {
    if (typeof input?.enabled !== "boolean" || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) {
      fail(400, "invalid_rawrag_request", "RawRAG 配置参数无效。");
    }
    const nextEmb = input.embedding !== undefined ? normalizeRef(input.embedding, "embedding", true) : undefined;
    const nextRerank = input.rerank !== undefined ? normalizeRef(input.rerank, "rerank", true) : undefined;

    let embeddingChanged = false;
    await this.#d.getHarness().commit(async (tx) => {
      const doc = await tx.doc(BuiltinMemoryDoc) as unknown as BuiltinMemoryDocState;
      const cur = cloneConfig(doc.rawRag);
      if (cur.revision !== input.expectedRevision) {
        fail(409, "rawrag_conflict", "RawRAG 设置已在其他窗口更新，请刷新后重试。");
      }
      const embedding = nextEmb === undefined ? cur.embedding : (nextEmb ?? undefined);
      const rerank = nextRerank === undefined ? cur.rerank : nextRerank;
      if (input.enabled && !embedding) {
        fail(400, "rawrag_embedding_required", "启用 RawRAG 必须选择一个 Embedding 模型。");
      }
      if (embedding?.source === "provider") {
        const res = await this.#resolveRef("embedding", embedding);
        if (res.kind === "error") fail(400, "rawrag_invalid_embedding", res.message);
      }
      if (rerank && rerank.source === "provider") {
        const res = await this.#resolveRef("rerank", rerank);
        if (res.kind === "error") fail(400, "rawrag_invalid_rerank", res.message);
      }
      const prevKey = computeRawRagModelKey(cur.embedding);
      const nextKey = computeRawRagModelKey(embedding);
      embeddingChanged = prevKey !== nextKey;
      const updated: P.RawRagConfig = {
        enabled: input.enabled,
        revision: cur.revision + 1,
        ...(embedding ? { embedding } : {}),
        ...(rerank === null ? { rerank: null } : rerank ? { rerank } : {}),
      };
      doc.rawRag = updated;
      this.#cfg = cloneConfig(updated);
    }, ctx);

    this.#resetBreaker("embedding");
    this.#resetBreaker("rerank");
    if (embeddingChanged) this.#queryCache.clear();
    if (this.isEnabled()) this.scheduleIndexing();
    this.#d.onStatusChanged?.();
    return this.getStateView(ctx);
  }

  async prepare(req: P.RawRagPrepareRequest, ctx: Context = BG): Promise<P.RawRagStateView> {
    const doc = await this.#d.getHarness().snapshot(BuiltinMemoryDoc, ctx).catch(() => undefined);
    this.#cfg = cloneConfig((doc as BuiltinMemoryDocState | undefined)?.rawRag);
    const tasks: Array<{ role: "embedding" | "rerank"; presetId: string }> = [];
    if (req?.presetId) {
      const spec = findLocalRawRagPresetById(req.presetId);
      if (!spec) return fail(400, "invalid_rawrag_preset", "未知的本机模型预设。");
      tasks.push({ role: spec.role, presetId: spec.id });
    } else {
      const target = req?.target ?? "all";
      if (!["embedding", "rerank", "all"].includes(target)) fail(400, "invalid_rawrag_prepare", "准备目标无效。");
      if ((target === "embedding" || target === "all") && this.#cfg.embedding?.source === "local" && this.#cfg.embedding.presetId) {
        tasks.push({ role: "embedding", presetId: this.#cfg.embedding.presetId });
      }
      if ((target === "rerank" || target === "all") && this.#cfg.rerank?.source === "local" && this.#cfg.rerank.presetId) {
        tasks.push({ role: "rerank", presetId: this.#cfg.rerank.presetId });
      }
    }
    if (tasks.length && !this.#d.fetch) {
      const eng = this.local.getEngineInfo();
      if (!eng.available) fail(503, "rawrag_engine_missing", eng.error ?? "未找到内置 GPU 推理引擎（llama-server）。");
    }
    for (const t of tasks) {
      this.#resetBreaker(t.role);
      const job = this.local.startPrepare(t.role, t.presetId);
      void job.then(() => {
        if (this.isEnabled()) this.scheduleIndexing();
        this.#d.onStatusChanged?.();
      }, () => {
        this.#d.onStatusChanged?.();
      });
    }
    return this.getStateView(ctx);
  }

  async cancelPrepare(req: P.RawRagCancelRequest = {}, ctx: Context = BG): Promise<P.RawRagStateView> {
    await this.local.cancelPrepare(req?.presetId);
    this.#d.onStatusChanged?.();
    return this.getStateView(ctx);
  }

  async deleteLocalModel(req: P.RawRagDeleteRequest, ctx: Context = BG): Promise<P.RawRagStateView> {
    if (req?.allLegacy) {
      await this.local.deleteAllLegacyModels();
    } else {
      const presetId = typeof req?.presetId === "string" ? req.presetId.trim() : "";
      if (!presetId) fail(400, "invalid_rawrag_delete", "请选择要删除的本机模型。");
      await this.local.deletePreset(presetId);
      const spec = findLocalRawRagPresetById(presetId);
      if (spec) this.#resetBreaker(spec.role);
      if (this.#cfg.embedding?.source === "local" && this.#cfg.embedding.presetId === presetId) {
        this.#queryCache.clear();
      }
    }
    this.#d.onStatusChanged?.();
    return this.getStateView(ctx);
  }

  async test(ctx: Context = BG): Promise<P.RawRagTestResult> {
    const doc = await this.#d.getHarness().snapshot(BuiltinMemoryDoc, ctx).catch(() => undefined);
    this.#cfg = cloneConfig((doc as BuiltinMemoryDocState | undefined)?.rawRag);
    this.#resetBreaker("embedding");
    this.#resetBreaker("rerank");

    let embOut: P.RawRagTestResult["embedding"];
    if (this.#cfg.embedding) {
      const t0 = this.#now();
      try {
        const vecs = await this.#embedRaw(["Kulo RawRAG health check"], "query", 15_000);
        embOut = { ok: true, dim: vecs[0]?.length, latencyMs: Math.max(0, this.#now() - t0) };
      } catch (err) {
        embOut = { ok: false, latencyMs: Math.max(0, this.#now() - t0), error: this.#d.redact(err instanceof Error ? err.message : "Embedding 测试失败") };
      }
    }

    let rerankOut: P.RawRagTestResult["rerank"];
    if (this.#cfg.rerank) {
      const t0 = this.#now();
      try {
        const hits = await this.#rerankRaw("去机场乘什么", ["明天去机场坐地铁", "今天午饭吃拉面"], 2, 15_000);
        rerankOut = { ok: hits.length > 0, topScore: hits[0]?.score, latencyMs: Math.max(0, this.#now() - t0) };
      } catch (err) {
        rerankOut = { ok: false, latencyMs: Math.max(0, this.#now() - t0), error: this.#d.redact(err instanceof Error ? err.message : "Rerank 测试失败") };
      }
    }

    return compact({
      ok: Boolean(embOut?.ok && (!rerankOut || rerankOut.ok)),
      embedding: embOut,
      rerank: rerankOut,
    });
  }

  async #embedRaw(
    texts: readonly string[],
    inputType: "query" | "document",
    timeoutMs: number,
    opts: { softDeadline?: boolean; priority?: "interactive" | "background"; onLateVectors?: (vecs: Float32Array[]) => void; authorize?: () => Promise<void> } = {},
  ): Promise<Float32Array[]> {
    const ref = this.#cfg.embedding;
    if (!ref) fail(400, "rawrag_unconfigured", "未配置 Embedding 模型。");
    const safeTexts = texts.map((t) => this.#sanitize(t) || " ");
    const resolved = await this.#resolveRef("embedding", ref);
    await opts.authorize?.();
    if (resolved.kind === "local") {
      return this.local.embed(resolved.presetId, safeTexts, inputType, {
        ...(opts.softDeadline ? { softTimeoutMs: timeoutMs } : { timeoutMs }),
        priority: opts.priority,
        onLateVectors: opts.onLateVectors,
        authorize: opts.authorize,
      });
    }
    if (resolved.kind === "provider") {
      return embedWithProvider(resolved.conn, safeTexts, { inputType, timeoutMs, fetch: this.#d.fetch });
    }
    return fail(400, "rawrag_invalid_embedding", resolved.kind === "error" ? resolved.message : "Embedding 模型不可用。");
  }

  async #rerankRaw(
    query: string,
    documents: readonly string[],
    topN: number,
    timeoutMs: number,
    opts: { softDeadline?: boolean; authorize?: () => Promise<void> } = {},
  ): Promise<RawRagRerankHit[]> {
    const ref = this.#cfg.rerank;
    if (!ref) return [];
    const safeQuery = this.#sanitize(query);
    const safeDocs = documents.map((d) => this.#sanitize(d));
    const resolved = await this.#resolveRef("rerank", ref);
    await opts.authorize?.();
    if (resolved.kind === "local") {
      return this.local.rerank(resolved.presetId, safeQuery, safeDocs, {
        topN,
        authorize: opts.authorize,
        ...(opts.softDeadline ? { softTimeoutMs: timeoutMs } : { timeoutMs }),
      });
    }
    if (resolved.kind === "provider") {
      return rerankWithProvider(resolved.conn, safeQuery, safeDocs, { topN, timeoutMs, fetch: this.#d.fetch });
    }
    return fail(400, "rawrag_invalid_rerank", resolved.kind === "error" ? resolved.message : "Rerank 模型不可用。");
  }

  async embedQueryForRecall(
    query: string,
    opts: { timeoutMs: number; softDeadline?: boolean; accessKey?: string; authorize?: () => Promise<void> },
  ): Promise<{ queryVector: Float32Array; embeddingModel: string } | undefined> {
    if (!this.isEnabled() || this.#isBreakerOpen("embedding")) return undefined;
    const modelKey = this.#activeModelKey();
    const clean = this.#sanitize(query);
    if (!modelKey || !clean) return undefined;
    const authorize = this.#guard(opts.authorize);
    const cacheKey = createHash("sha256").update(JSON.stringify([modelKey, this.#d.getClearEpoch(), opts.accessKey, clean])).digest("hex");
    const cached = this.#queryCache.get(cacheKey);
    if (cached) {
      await authorize();
      return { queryVector: cached, embeddingModel: modelKey };
    }
    if (this.#cfg.embedding?.source === "local" && this.#cfg.embedding.presetId) {
      const st = await this.local.getStatus("embedding", this.#cfg.embedding.presetId);
      if (st.state !== "ready") return undefined;
    }
    try {
      const vecs = await this.#embedRaw([clean], "query", opts.timeoutMs, {
        authorize,
        softDeadline: opts.softDeadline ?? true,
        priority: "interactive",
        onLateVectors: (lateVecs) => {
          if (!opts.authorize && lateVecs[0] && this.isEnabled() && this.#activeModelKey() === modelKey) this.#cacheQueryVector(cacheKey, lateVecs[0]);
        },
      });
      const vec = vecs[0];
      if (!vec) return undefined;
      await authorize();
      this.#recordSuccess("embedding");
      this.#cacheQueryVector(cacheKey, vec);
      return { queryVector: vec, embeddingModel: modelKey };
    } catch (err) {
      if (!isNonBreakerLocalError(err)) {
        this.#recordFailure("embedding", err);
      }
      return undefined;
    }
  }

  async #tryRerank(
    query: string,
    docs: readonly string[],
    topN: number,
    timeoutMs: number,
    softDeadline = true,
    authorize?: () => Promise<void>,
  ): Promise<RawRagRerankHit[] | undefined> {
    if (!this.isEnabled() || !this.#cfg.rerank || this.#isBreakerOpen("rerank") || !docs.length) return undefined;
    if (this.#cfg.rerank.source === "local" && this.#cfg.rerank.presetId) {
      const st = await this.local.getStatus("rerank", this.#cfg.rerank.presetId);
      if (st.state !== "ready") return undefined;
    }
    try {
      const guard = this.#guard(authorize);
      const hits = await this.#rerankRaw(query, docs, topN, timeoutMs, { softDeadline, authorize: guard });
      await guard();
      this.#recordSuccess("rerank");
      return hits;
    } catch (err) {
      if (!isNonBreakerLocalError(err)) {
        this.#recordFailure("rerank", err);
      }
      return undefined;
    }
  }

  async rerankMemoryHits(
    query: string,
    hits: readonly BuiltinMemoryRecallHit[],
    limit: number,
    opts: { timeoutMs?: number; minScore?: number; maxPool?: number } = {},
  ): Promise<BuiltinMemoryRecallHit[]> {
    const needsFilter = opts.minScore !== undefined && opts.minScore > 0;
    if (!hits.length || (!needsFilter && hits.length <= 1) || !this.#cfg.rerank || !this.isEnabled()) {
      return hits.slice(0, limit);
    }
    const isLargeLocalRerank = this.#cfg.rerank.source === "local" && this.#cfg.rerank.presetId === "local-qwen3-reranker-4b";
    const defaultCap = this.#cfg.rerank.source === "local" ? (isLargeLocalRerank ? 16 : 24) : 48;
    const cap = opts.maxPool ? Math.min(defaultCap, Math.max(1, opts.maxPool)) : defaultCap;
    const pool = hits.slice(0, cap);
    const docs = pool.map((h) => formatMemoryForRerank(h));
    const ranked = await this.#tryRerank(query, docs, pool.length, opts.timeoutMs ?? 8_000, true);
    if (!ranked?.length) return hits.slice(0, limit);
    return rankMemoryRerankHits(pool, ranked, limit, opts.minScore !== undefined ? { minScore: opts.minScore } : undefined);
  }

  async enhanceHistoryHits(
    input: RawRagHistoryCandidateInput,
  ): Promise<Array<HistoryCandidate & { position: number; semantic: boolean; windowEids?: number[] }> | undefined> {
    if (!this.isEnabled() || input.expired?.()) return undefined;
    const isDeep = input.mode === "search" && !input.expired;
    const authorize = this.#guard(input.authorize);
    const emb = await this.embedQueryForRecall(input.query, {
      authorize, accessKey: input.accessKey,
      timeoutMs: isDeep ? 4_000 : 450,
      softDeadline: true,
    });
    if (!emb || input.expired?.()) return undefined;

    const hasRerank = this.hasRerank();
    const isLargeLocalRerank = this.#cfg.rerank?.source === "local" && this.#cfg.rerank.presetId === "local-qwen3-reranker-4b";
    const candLimit = this.#cfg.rerank
      ? (this.#cfg.rerank.source === "local" ? (isDeep ? (isLargeLocalRerank ? 16 : 36) : (isLargeLocalRerank ? 8 : 10)) : (isDeep ? 128 : 16))
      : Math.max(input.limit * 2, 36);
    const vecFilter = this.getVectorFilter(hasRerank);
    const vecHits = this.#d.historyIndex.vectorSearch(input.sources, emb.queryVector, emb.embeddingModel, {
      limit: candLimit,
      role: input.role,
      after: input.after,
      before: input.before,
      excluded: input.excluded,
      minCosine: vecFilter.minCosine,
      relativeDrop: vecFilter.relativeDrop,
    });
    if (!vecHits.length && !input.ftsHits.length) return [];

    const ftsRank = new Map<number, number>();
    const vecRank = new Map<number, number>();
    const byEid = new Map<number, HistoryCandidate & {
      position: number; text?: string; semantic: boolean; role?: "user" | "assistant"; created?: number; windowEids?: number[];
    }>();

    input.ftsHits.forEach((h, i) => {
      ftsRank.set(h.eid, i + 1);
      byEid.set(h.eid, {
        cid: h.cid, eid: h.eid, first_id: h.first_id, last_id: h.last_id, digest: h.digest, version: h.version,
        position: h.position ?? 0, semantic: false, role: h.role, created: h.created,
      });
    });
    vecHits.forEach((v, i) => {
      const rank = i + 1;
      // Unify FTS + Vector RRF across multi-turn windows: if any turn in v.windowEids
      // already has an FTS hit in the same conversation, merge onto the best-ranked FTS eid.
      const windowSet = v.windowEids?.length ? v.windowEids : [v.eid];
      let targetEid: number | undefined;
      let bestFtsRank = Infinity;
      for (const weid of windowSet) {
        const existing = byEid.get(weid);
        const fr = ftsRank.get(weid);
        if (existing && existing.cid === v.cid && fr !== undefined && fr < bestFtsRank) {
          bestFtsRank = fr;
          targetEid = weid;
        }
      }
      if (targetEid === undefined && byEid.get(v.eid)?.cid === v.cid) {
        targetEid = v.eid;
      }
      if (targetEid !== undefined) {
        const prev = byEid.get(targetEid)!;
        const prevVecRank = vecRank.get(targetEid);
        if (prevVecRank === undefined || rank < prevVecRank) {
          vecRank.set(targetEid, rank);
          prev.text = v.text;
        }
        prev.semantic = true;
        prev.role ??= v.role;
        prev.created ??= v.created;
        prev.windowEids = prev.windowEids
          ? [...new Set([...prev.windowEids, ...windowSet])]
          : [...windowSet];
      } else {
        vecRank.set(v.eid, rank);
        byEid.set(v.eid, {
          cid: v.cid, eid: v.eid, first_id: v.first_id, last_id: v.last_id, digest: v.digest, version: v.version,
          position: v.position, text: v.text, semantic: true, role: v.role, created: v.created, windowEids: [...windowSet],
        });
      }
    });

    const mergedSorted = [...byEid.values()].map((item) => {
      const fr = ftsRank.get(item.eid);
      const vr = vecRank.get(item.eid);
      const rrf = (vr ? 0.55 / (60 + vr) : 0) + (fr ? 0.45 / (60 + fr) : 0);
      return { item, rrf, hasFts: fr !== undefined, role: item.role };
    }).sort((a, b) =>
      b.rrf - a.rrf
      || Number(b.role === "user") - Number(a.role === "user")
      || (b.item.created ?? 0) - (a.item.created ?? 0),
    );
    const poolMaxPerGroup = input.sources.length >= 6
      ? Math.max(4, Math.ceil(candLimit / Math.min(input.sources.length, 16)))
      : Math.max(3, Math.ceil(candLimit / 4));
    const merged = input.sources.length >= 2
      ? diversifyByGroup(mergedSorted, (m) => m.item.cid, { maxPerGroup: poolMaxPerGroup, limit: candLimit })
      : mergedSorted.slice(0, candLimit);
    const applyPostDiversity = input.diversify ?? (isDeep && input.sources.length >= 2 && input.limit >= 4);
    const postMaxPerGroup = applyPostDiversity && isDeep && input.sources.length >= 2 ? 2 : undefined;

    if (hasRerank && merged.length > 0 && !input.expired?.()) {
      const missing = merged.filter((m) => !m.item.text).map((m) => ({
        cid: m.item.cid, eid: m.item.eid, position: m.item.position,
      }));
      const previews = missing.length ? this.#d.historyIndex.previewTexts(missing, true) : new Map<number, string>();
      const docs = merged.map((m) => formatDocForRerank(
        m.item.text || previews.get(m.item.eid) || "",
        { createdAt: m.item.created, role: m.item.role },
      ));
      // Revalidate each window against the transcript before handing any text to
      // a provider. Queued local RPCs and late results also recheck the grant.
      let checked = false;
      const reranked = await this.#tryRerank(input.query, docs, merged.length, isDeep ? 12_000 : 1_000, true, async () => {
        if (!checked) await input.authorize?.(merged.map(m => m.item));
        checked = true;
        await authorize();
      });
      await authorize();
      if (reranked?.length) {
        const fused = fuseRerankAndRrf(merged, reranked, {
          mode: input.mode,
          limit: input.limit,
          ...(postMaxPerGroup ? { getGroupKey: (item) => item.cid, maxPerGroup: postMaxPerGroup, maxHighPerGroup: 3 } : {}),
        });
        return fused.map((item) => ({
          cid: item.cid, eid: item.eid, first_id: item.first_id, last_id: item.last_id,
          digest: item.digest, version: item.version, position: item.position, semantic: item.semantic,
          ...(item.windowEids ? { windowEids: item.windowEids } : {}),
        }));
      }
    }

    const fallback = postMaxPerGroup
      ? diversifyByGroup(merged, (m) => m.item.cid, { maxPerGroup: postMaxPerGroup, limit: input.limit })
      : merged.slice(0, input.limit);
    return fallback.map((m) => ({
      cid: m.item.cid, eid: m.item.eid, first_id: m.item.first_id, last_id: m.item.last_id,
      digest: m.item.digest, version: m.item.version, position: m.item.position, semantic: m.item.semantic,
      ...(m.item.windowEids ? { windowEids: m.item.windowEids } : {}),
    }));
  }

  scheduleIndexing(delayMs = 150): void {
    if (this.#closed || !this.isEnabled() || this.#indexTimer) return;
    this.#indexTimer = setTimeout(() => {
      this.#indexTimer = null;
      void this.drainIndexing().catch(() => {});
    }, delayMs);
    this.#indexTimer.unref?.();
  }

  drainIndexing(): Promise<void> {
    return this.#indexQueue.run(async () => {
      if (this.#closed || !this.isEnabled() || this.#isBreakerOpen("embedding")) return;
      const modelKey = this.#activeModelKey();
      if (!modelKey) return;
      if (this.#cfg.embedding?.source === "local" && this.#cfg.embedding.presetId) {
        const st = await this.local.getStatus("embedding", this.#cfg.embedding.presetId);
        if (st.state !== "ready") return;
      }
      this.#indexing = true;
      const batchSize = this.#cfg.embedding?.source === "local" ? LOCAL_INDEX_BATCH : PROVIDER_INDEX_BATCH;
      try {
        while (!this.#closed && this.isEnabled() && this.#activeModelKey() === modelKey && !this.#isBreakerOpen("embedding")) {
          const chunks = this.#d.historyIndex.pendingChunks(modelKey, batchSize);
          if (!chunks.length) break;
          let vecs: Float32Array[];
          try {
            const authorize = this.#guard(() => this.#d.authorizeHistoryIndex?.(chunks) ?? Promise.resolve());
            vecs = await this.#embedRaw(chunks.map((c) => c.text), "document", 30_000, { priority: "background", authorize });
            await authorize();
            this.#recordSuccess("embedding");
          } catch (err) {
            if (!isNonBreakerLocalError(err)) this.#recordFailure("embedding", err);
            break;
          }
          if (this.#closed || this.#activeModelKey() !== modelKey) break;
          this.#d.historyIndex.putChunkVectors(modelKey, chunks.map((c, i) => ({
            id: c.id, cid: c.cid, version: c.version, vector: vecs[i]!,
          })));
          await yieldToChat();
        }
        if (!this.#closed && this.isEnabled() && this.#activeModelKey() === modelKey && !this.#isBreakerOpen("embedding")) {
          this.#d.historyIndex.pruneStaleChunkVectors(modelKey);
        }

        while (!this.#closed && this.isEnabled() && this.#activeModelKey() === modelKey && !this.#isBreakerOpen("embedding")) {
          const clearEpoch = this.#d.getClearEpoch();
          const mems = await this.#d.store.pendingEmbeddings(modelKey, batchSize);
          if (!mems.length) break;
          let vecs: Float32Array[];
          try {
            vecs = await this.#embedRaw(mems.map((m) => m.content), "document", 30_000, { priority: "background", authorize: this.#guard() });
            this.#recordSuccess("embedding");
          } catch (err) {
            if (!isNonBreakerLocalError(err)) this.#recordFailure("embedding", err);
            break;
          }
          if (this.#closed || this.#activeModelKey() !== modelKey || clearEpoch !== this.#d.getClearEpoch()) break;
          await this.#d.store.updateEmbeddings(modelKey, clearEpoch, mems.map((m, i) => ({
            id: m.id, bank: m.bank, contentHash: m.contentHash, vector: vecs[i]!,
          })));
          await yieldToChat();
        }
      } finally {
        this.#indexing = false;
      }
    });
  }
}
