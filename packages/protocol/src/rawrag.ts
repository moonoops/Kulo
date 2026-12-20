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

export interface RawRagModelRuntimeStatus<S extends string = string> {
  state: S;
  progress?: number;
  dim?: number;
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
  embedding: RawRagModelRuntimeStatus<RawRagEmbeddingState>;
  rerank: RawRagModelRuntimeStatus<RawRagRerankState>;
  indexing: RawRagIndexingStatus;
}

export interface RawRagLocalEmbeddingPreset {
  id: string;
  label: string;
  sizeMb: number;
  dim: number;
}

export interface RawRagLocalRerankPreset {
  id: string;
  label: string;
  sizeMb: number;
}

export interface RawRagStateView {
  config: RawRagConfig;
  status: RawRagRuntimeStatus;
  localPresets: {
    embedding: RawRagLocalEmbeddingPreset[];
    rerank: RawRagLocalRerankPreset[];
  };
}

export interface RawRagUpdateRequest {
  expectedRevision: number;
  enabled: boolean;
  embedding?: RawRagModelRef | null;
  rerank?: RawRagModelRef | null;
}

export interface RawRagPrepareRequest {
  target: "embedding" | "rerank" | "all";
}

export interface RawRagTestResult {
  ok: boolean;
  embedding?: { ok: boolean; dim?: number; latencyMs: number; error?: string };
  rerank?: { ok: boolean; topScore?: number; latencyMs: number; error?: string };
}
