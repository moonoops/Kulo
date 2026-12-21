export type RawRagModelSource = "local" | "provider";

export interface RawRagModelRef {
  source: RawRagModelSource;
  presetId?: string;
  providerId?: string;
  modelId?: string;
}

export interface RawRagConfig {
  enabled: boolean;
  revision: number;
  embedding?: RawRagModelRef;
  /** `null` explicitly disables reranking (hybrid FTS5 + embedding only). */
  rerank?: RawRagModelRef | null;
}

export type RawRagEmbeddingState = "unconfigured" | "unprepared" | "preparing" | "ready" | "error";
export type RawRagRerankState = "disabled" | "unprepared" | "preparing" | "ready" | "error";
export type RawRagLocalPresetTier = "standard" | "high";
export type RawRagLocalPresetState = "unprepared" | "preparing" | "ready" | "error";

export interface RawRagModelRuntimeStatus<S extends string = string> {
  state: S;
  progress?: number;
  downloadedBytes?: number;
  totalBytes?: number;
  dim?: number;
  error?: string;
}

export interface RawRagEngineStatus {
  available: boolean;
  backend: "metal" | "vulkan" | "cpu";
  tag?: string;
  error?: string;
}

export interface RawRagIndexingStatus {
  pending: boolean;
  indexedChunks: number;
  totalChunks: number;
  indexedMemories: number;
  totalMemories: number;
  modelKey?: string;
}

export interface RawRagRuntimeStatus {
  active: boolean;
  degradedReason?: string;
  engine?: RawRagEngineStatus;
  embedding: RawRagModelRuntimeStatus<RawRagEmbeddingState>;
  rerank: RawRagModelRuntimeStatus<RawRagRerankState>;
  indexing: RawRagIndexingStatus;
}

export interface RawRagLocalEmbeddingPreset {
  id: string;
  label: string;
  tier: RawRagLocalPresetTier;
  sizeMb: number;
  bytes: number;
  dim: number;
  state: RawRagLocalPresetState;
  progress?: number;
  downloadedBytes?: number;
  error?: string;
}

export interface RawRagLocalRerankPreset {
  id: string;
  label: string;
  tier: RawRagLocalPresetTier;
  sizeMb: number;
  bytes: number;
  state: RawRagLocalPresetState;
  progress?: number;
  downloadedBytes?: number;
  error?: string;
}

export interface RawRagLegacyLocalModel {
  id: string;
  label: string;
  bytes: number;
  sizeMb: number;
}

export interface RawRagStateView {
  config: RawRagConfig;
  status: RawRagRuntimeStatus;
  localPresets: {
    embedding: RawRagLocalEmbeddingPreset[];
    rerank: RawRagLocalRerankPreset[];
  };
  legacyModels: RawRagLegacyLocalModel[];
}

export interface RawRagUpdateRequest {
  expectedRevision: number;
  enabled: boolean;
  embedding?: RawRagModelRef | null;
  rerank?: RawRagModelRef | null;
}

export interface RawRagPrepareRequest {
  target?: "embedding" | "rerank" | "all";
  presetId?: string;
}

export interface RawRagCancelRequest {
  presetId?: string;
}

export interface RawRagDeleteRequest {
  presetId?: string;
  allLegacy?: boolean;
}

export interface RawRagTestResult {
  ok: boolean;
  embedding?: { ok: boolean; dim?: number; latencyMs: number; error?: string };
  rerank?: { ok: boolean; topScore?: number; latencyMs: number; error?: string };
}
