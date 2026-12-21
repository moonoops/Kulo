import type * as P from "@kulo/protocol";
import { l2Normalize } from "./memory-text-tokens.js";

export type LocalRawRagRole = "embedding" | "rerank";

export interface LocalRawRagDownloadSource {
  mirror: "huggingface" | "modelscope";
  url: string;
  bytes: number;
  sha256: string;
}

export interface LocalRawRagPresetSpec {
  id: string;
  role: LocalRawRagRole;
  tier: P.RawRagLocalPresetTier;
  label: string;
  sizeMb: number;
  bytes: number;
  dim?: number;
  ctxSize: number;
  ubatchSize: number;
  pooling: "last" | "rank";
  mode: "qwen3-embed" | "qwen3-rerank";
  localName: string;
  sources: readonly LocalRawRagDownloadSource[];
}

export const QWEN3_EMBED_INSTRUCT =
  "Given a search query, retrieve relevant memories or conversation excerpts that answer or relate to the query";

export const QWEN3_RERANK_INSTRUCT =
  "Given a search query, retrieve relevant memory or conversation excerpts that answer or relate to the query";

export const LOCAL_EMBEDDING_PRESETS: readonly LocalRawRagPresetSpec[] = [
  {
    id: "local-qwen3-embedding-4b",
    role: "embedding",
    tier: "high",
    label: "Qwen3-Embedding-4B",
    bytes: 2_496_703_776,
    sizeMb: Math.round(2_496_703_776 / (1024 * 1024)),
    dim: 1024,
    ctxSize: 2048,
    ubatchSize: 2048,
    pooling: "last",
    mode: "qwen3-embed",
    localName: "Qwen3-Embedding-4B-Q4_K_M.gguf",
    sources: [
      {
        mirror: "modelscope",
        url: "https://modelscope.cn/models/Qwen/Qwen3-Embedding-4B-GGUF/resolve/master/Qwen3-Embedding-4B-Q4_K_M.gguf",
        bytes: 2_496_703_776,
        sha256: "2b0cf8f17b4c723c27303015383c27ec4bf2d8314bb677d05e920dd70bb0f16b",
      },
      {
        mirror: "huggingface",
        url: "https://huggingface.co/Qwen/Qwen3-Embedding-4B-GGUF/resolve/f4602530db1d980e16da9d7d3a70294cf5c190be/Qwen3-Embedding-4B-Q4_K_M.gguf",
        bytes: 2_496_703_776,
        sha256: "2b0cf8f17b4c723c27303015383c27ec4bf2d8314bb677d05e920dd70bb0f16b",
      },
    ],
  },
  {
    id: "local-qwen3-embedding-0.6b",
    role: "embedding",
    tier: "standard",
    label: "Qwen3-Embedding-0.6B",
    bytes: 639_150_592,
    sizeMb: Math.round(639_150_592 / (1024 * 1024)),
    dim: 1024,
    ctxSize: 2048,
    ubatchSize: 2048,
    pooling: "last",
    mode: "qwen3-embed",
    localName: "Qwen3-Embedding-0.6B-Q8_0.gguf",
    sources: [
      {
        mirror: "modelscope",
        url: "https://modelscope.cn/models/Qwen/Qwen3-Embedding-0.6B-GGUF/resolve/master/Qwen3-Embedding-0.6B-Q8_0.gguf",
        bytes: 639_150_592,
        sha256: "06507c7b42688469c4e7298b0a1e16deff06caf291cf0a5b278c308249c3e439",
      },
      {
        mirror: "huggingface",
        url: "https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF/resolve/370f27d7550e0def9b39c1f16d3fbaa13aa67728/Qwen3-Embedding-0.6B-Q8_0.gguf",
        bytes: 639_150_592,
        sha256: "06507c7b42688469c4e7298b0a1e16deff06caf291cf0a5b278c308249c3e439",
      },
    ],
  },
];

export const LOCAL_RERANK_PRESETS: readonly LocalRawRagPresetSpec[] = [
  {
    id: "local-qwen3-reranker-0.6b",
    role: "rerank",
    tier: "standard",
    label: "Qwen3-Reranker-0.6B",
    bytes: 639_153_184,
    sizeMb: Math.round(639_153_184 / (1024 * 1024)),
    ctxSize: 2048,
    ubatchSize: 2048,
    pooling: "rank",
    mode: "qwen3-rerank",
    localName: "qwen3-reranker-0.6b-q8_0.gguf",
    sources: [
      {
        mirror: "modelscope",
        url: "https://modelscope.cn/models/ggml-org/Qwen3-Reranker-0.6B-Q8_0-GGUF/resolve/master/qwen3-reranker-0.6b-q8_0.gguf",
        bytes: 639_153_184,
        sha256: "22c9979ce4fbcdc5acdc310c6641c32797eff1aa980b8f7a2db8a8ea23429a48",
      },
      {
        mirror: "huggingface",
        url: "https://huggingface.co/ggml-org/Qwen3-Reranker-0.6B-Q8_0-GGUF/resolve/a02f48bb4f057028298c21fa033da2b30d7742d5/qwen3-reranker-0.6b-q8_0.gguf",
        bytes: 639_153_184,
        sha256: "22c9979ce4fbcdc5acdc310c6641c32797eff1aa980b8f7a2db8a8ea23429a48",
      },
    ],
  },
  {
    id: "local-qwen3-reranker-4b",
    role: "rerank",
    tier: "high",
    label: "Qwen3-Reranker-4B",
    bytes: 2_496_717_440,
    sizeMb: Math.round(2_496_717_440 / (1024 * 1024)),
    ctxSize: 2048,
    ubatchSize: 2048,
    pooling: "rank",
    mode: "qwen3-rerank",
    localName: "Qwen3-Reranker-4B-Q4_K_M.gguf",
    sources: [
      {
        mirror: "modelscope",
        url: "https://modelscope.cn/models/guweigui/Qwen3-Reranker-4B-Q4_K_M-GGUF/resolve/master/Qwen3-Reranker-4B-Q4_K_M.gguf",
        bytes: 2_496_717_376,
        sha256: "d918c211d3ba339b0da87a7afe02eae48474e8194a60b01e0ae7f86a9a7c8db1",
      },
      {
        mirror: "huggingface",
        url: "https://huggingface.co/Voodisss/Qwen3-Reranker-4B-GGUF-llama_cpp/resolve/1b452c803342e73ac3644551b727dfd51a09fd5b/Qwen3-Reranker-4B-Q4_K_M.gguf",
        bytes: 2_496_717_440,
        sha256: "2a693b22cc8122353562c2d261a3894301c14c6eecce7304bc29968f8994258b",
      },
    ],
  },
];

export const DEFAULT_LOCAL_EMBEDDING_PRESET = "local-qwen3-embedding-4b";
export const DEFAULT_LOCAL_RERANK_PRESET = "local-qwen3-reranker-0.6b";

const ALL_PRESETS = new Map<string, LocalRawRagPresetSpec>(
  [...LOCAL_EMBEDDING_PRESETS, ...LOCAL_RERANK_PRESETS].map((p) => [p.id, p]),
);

export function findLocalRawRagPreset(role: LocalRawRagRole, presetId?: string): LocalRawRagPresetSpec | undefined {
  if (!presetId) return undefined;
  const spec = ALL_PRESETS.get(presetId);
  return spec && spec.role === role ? spec : undefined;
}

export function findLocalRawRagPresetById(presetId?: string): LocalRawRagPresetSpec | undefined {
  if (!presetId) return undefined;
  return ALL_PRESETS.get(presetId);
}

export function isAllowedModelDownloadHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return (
    h === "huggingface.co"
    || h.endsWith(".huggingface.co")
    || h.endsWith(".hf.co")
    || h === "modelscope.cn"
    || h.endsWith(".modelscope.cn")
    || h.endsWith(".aliyuncs.com")
  );
}

export function formatQwen3EmbedInput(text: string, inputType: "query" | "document"): string {
  if (inputType !== "query") return text;
  if (text.startsWith("Instruct:")) return text;
  return `Instruct: ${QWEN3_EMBED_INSTRUCT}\nQuery: ${text}`;
}

export function formatQwen3RerankPair(query: string, documents: readonly string[]): { query: string; documents: string[] } {
  const formattedQuery = query.startsWith("<Instruct>:")
    ? query
    : `<Instruct>: ${QWEN3_RERANK_INSTRUCT}\n<Query>: ${query}`;
  const formattedDocs = documents.map((d) => (d.startsWith("<Document>:") ? d : `<Document>: ${d}`));
  return { query: formattedQuery, documents: formattedDocs };
}

export function normalizeAndTruncateVector(raw: readonly number[], targetDim?: number): Float32Array | null {
  const len = targetDim && raw.length > targetDim ? targetDim : raw.length;
  if (len < 4) return null;
  const arr = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    const v = raw[i];
    if (typeof v !== "number" || !Number.isFinite(v)) return null;
    arr[i] = v;
  }
  return l2Normalize(arr);
}
