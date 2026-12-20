import {
  isConversationModel, type HindsightEmbeddingsModel as EmbModel, type HindsightEmbeddingsProvider as EmbProv,
  type HindsightModelProvider as ModelProv, type HindsightRerankerModel as RrModel,
  type HindsightRerankerProvider as RrProv, type HindsightServiceModel as SvcModel,
  type KuloSettingsView, type MemoryServiceOperation as MemOp, type MemoryServiceSnapshot, type ProviderCatalogItem,
} from "@kulo/protocol";
import { kuloRest } from "../../kulo-api";
import { translate as t } from "../../kulo-i18n";
import { createMiniEventBus } from "../../lib/async-hooks";
import { distinctLabels } from "./option-labels";

export type MemoryDialogueOperation = Extract<MemOp, "deploy" | "configure" | "uninstall">;
export const isMemoryDialogueOperation = (op: MemOp): op is MemoryDialogueOperation =>
  op === "deploy" || op === "configure" || op === "uninstall";
export const memoryEvents = createMiniEventBus<{ intent: MemOp; prefill: string; changed: MemoryServiceSnapshot; focus: undefined }>();
const memSlot = { intent: null as MemOp | null, prefill: null as string | null, focus: false };
function takeMem<K extends keyof typeof memSlot>(key: K, reset: (typeof memSlot)[K]) {
  const val = memSlot[key];
  memSlot[key] = reset;
  return val;
}
function pushMem<K extends "intent" | "prefill" | "focus">(key: K, val: (typeof memSlot)[K], payload: K extends "focus" ? undefined : (typeof memSlot)[K]) {
  memSlot[key] = val;
  memoryEvents.emit(key, payload as never);
}
export const requestMemoryConnectionFocus = () => pushMem("focus", true, undefined);
export const requestMemoryAssistantPrefill = (draft: string) => pushMem("prefill", draft, draft);
export const requestMemoryService = (op: MemOp) => isMemoryDialogueOperation(op) ? pushMem("intent", op, op) : requestMemoryConnectionFocus();
export const takeMemoryAssistantPrefill = () => takeMem("prefill", null);
export const takePendingMemoryConnectionFocus = () => takeMem("focus", false);
export const takeMemoryServiceIntent = () => takeMem("intent", null);
export const publishMemoryService = (s: MemoryServiceSnapshot) => memoryEvents.emit("changed", s);
export const fetchMemoryProviders = () => kuloRest.listProviders().then((r) => r.providers).catch(() => undefined);

export const DEFAULT_ONNX_EMBEDDING_MODEL = "intfloat/multilingual-e5-small";
export const DEFAULT_ONNX_EMBEDDING_DIMENSIONS = 384;
export const DEFAULT_ONNX_RERANKER_MODEL = "hindsight-ai/hs-rerank-1";
export const CUSTOM_MODEL_OPTION = "__custom__";
export const SEPARATE_CONNECTION_OPTION = "__separate__";

export interface MemoryKuloConnectionOption {
  id: string; label: string; authType: "api_key" | "oauth"; baseUrl?: string; api?: string; model: string; models: string[];
}
export interface MemoryModelsDraft {
  provider: ModelProv; connectionId: string; model: string; baseUrl: string;
  embeddingsProvider: EmbProv; embeddingsConnectionId: string; embeddingsModel: string; embeddingsBaseUrl: string; embeddingsDimensions: string;
  rerankerProvider: RrProv; rerankerConnectionId: string; rerankerModel: string; rerankerBaseUrl: string;
}

type Lbl = string | (() => string);
type Spec<P extends string = string> = readonly [id: P, label: Lbl, model: string, url?: 1 | 0, key?: 1 | 0];
export type RetrievalStage = "embeddings" | "reranker";
const localOnnx = () => t("本机 ONNX", "Local ONNX");
export const evalLabel = (l: Lbl) => (typeof l === "function" ? l() : l);
export const directModelProviders = (): Array<{ value: Exclude<ModelProv, "kulo">; label: string }> => [
  { value: "openai", label: t("OpenAI 兼容 API", "OpenAI-compatible API") }, { value: "anthropic", label: "Anthropic" },
  { value: "gemini", label: "Gemini" }, { value: "groq", label: "Groq" }, { value: "ollama", label: "Ollama" },
];

export const RETRIEVAL_STAGES = {
  embeddings: {
    providers: [
      ["onnx", localOnnx, DEFAULT_ONNX_EMBEDDING_MODEL],
      ["openai", () => t("OpenAI 兼容 API", "OpenAI-compatible API"), "text-embedding-3-small", 1, 1],
      ["google", "Google Gemini", "gemini-embedding-001", 0, 1],
      ["cohere", "Cohere", "embed-multilingual-v3.0", 1, 1], ["tei", "TEI", "", 1, 0],
    ] as readonly Spec<EmbProv>[],
    presets: [
      ["intfloat/multilingual-e5-small", "multilingual-e5-small (384d)", 384], ["intfloat/multilingual-e5-base", "multilingual-e5-base (768d)", 768],
      ["Xenova/bge-small-zh-v1.5", "bge-small-zh-v1.5 (512d)", 512], ["BAAI/bge-m3", "bge-m3 (1024d)", 1024],
    ] as ReadonlyArray<readonly [string, string, number?]>,
    norm: (m: string) => (m === "BAAI/bge-small-zh-v1.5" ? "Xenova/bge-small-zh-v1.5" : m),
    reusable: (p: string, c: MemoryKuloConnectionOption) =>
      c.authType === "api_key" && Boolean(c.baseUrl)
      && (p === "google" ? c.api === "google-generative-ai" : p !== "openai" || !c.api || c.api.startsWith("openai-")),
    teiHint: "http://127.0.0.1:8080",
    teiErr: () => t("请填写 TEI 向量服务地址。", "Enter the TEI embedding service URL."),
    urlLabel: () => t("向量服务地址", "Embedding service URL"),
  },
  reranker: {
    providers: [
      ["onnx", localOnnx, DEFAULT_ONNX_RERANKER_MODEL], ["rrf", () => t("关闭重排（RRF）", "Disabled (RRF)"), ""],
      ["cohere", () => t("Cohere 兼容 API", "Cohere-compatible API"), "rerank-multilingual-v3.0", 1, 1],
      ["siliconflow", "SiliconFlow", "BAAI/bge-reranker-v2-m3", 1, 1],
      ["alibaba", () => t("阿里云 DashScope", "Alibaba DashScope"), "qwen3-rerank", 0, 1],
      ["zeroentropy", "ZeroEntropy", "zerank-2", 1, 1], ["tei", "TEI", "", 1, 0],
    ] as readonly Spec<RrProv>[],
    presets: [
      ["hindsight-ai/hs-rerank-1", "hs-rerank-1"], ["onnx-community/bge-reranker-v2-m3-ONNX", "bge-reranker-v2-m3"],
      ["BAAI/bge-reranker-base", "bge-reranker-base"],
    ] as ReadonlyArray<readonly [string, string, number?]>,
    norm: (m: string) => (m === "BAAI/bge-reranker-v2-m3" ? "onnx-community/bge-reranker-v2-m3-ONNX" : m),
    reusable: (_p: string, c: MemoryKuloConnectionOption) => c.authType === "api_key" && Boolean(c.baseUrl),
    teiHint: "http://127.0.0.1:8081",
    teiErr: () => t("请填写 TEI 重排服务地址。", "Enter the TEI rerank service URL."),
    urlLabel: () => t("重排服务地址", "Rerank service URL"),
  },
} as const;

export const stageSpec = (stage: RetrievalStage, provider: string) =>
  (RETRIEVAL_STAGES[stage].providers as readonly Spec[]).find((p) => p[0] === provider);

export function hasCustomRetrievalSettings(d: MemoryModelsDraft): boolean {
  const dims = d.embeddingsDimensions.trim();
  return d.embeddingsProvider !== "onnx" || d.rerankerProvider !== "onnx"
    || d.embeddingsModel.trim() !== DEFAULT_ONNX_EMBEDDING_MODEL || d.rerankerModel.trim() !== DEFAULT_ONNX_RERANKER_MODEL
    || Boolean(dims && dims !== String(DEFAULT_ONNX_EMBEDDING_DIMENSIONS))
    || Boolean(d.embeddingsBaseUrl.trim() || d.rerankerBaseUrl.trim() || d.embeddingsConnectionId.trim() || d.rerankerConnectionId.trim());
}

export function kuloMemoryConnections(settings?: KuloSettingsView, providers?: ProviderCatalogItem[]): MemoryKuloConnectionOption[] {
  const mv = settings?.blocks.model.value;
  const defP = mv?.defaultProvider;
  const defM = mv?.defaultModel.trim() ?? "";
  const convIds = (list?: ReadonlyArray<{ id: string }>) => (list ?? []).filter(isConversationModel).map((m) => m.id);
  const withLabels = (options: MemoryKuloConnectionOption[]) => {
    const labels = distinctLabels(options, o => o.label, o => o.id);
    return options.map(o => ({ ...o, label: labels.get(o.id)! }));
  };
  const mk = (
    id: string, label: string, authType: "api_key" | "oauth", ids: string[], baseUrl?: string, api?: string, fb = "",
  ): MemoryKuloConnectionOption => {
    const out = [...new Set(ids.map((m) => m.trim()).filter(Boolean))];
    if (defP === id && defM && !out.includes(defM)) out.unshift(defM);
    const models = out.length ? out : (fb ? [fb] : []);
    return {
      id, label, authType, ...(baseUrl ? { baseUrl } : {}), ...(api ? { api } : {}),
      model: (defP === id ? defM : "") || models[0] || fb, models,
    };
  };
  if (providers?.length) {
    const names = new Map((mv?.customProviders ?? []).map((cp) => [cp.id, cp.name?.trim()]));
    return withLabels(providers.flatMap((p) => {
      if (!p.authenticated) return [];
      const fb = p.id === "kulo-gateway" ? mv?.gatewayName?.trim() : names.get(p.id);
      const label = p.name && p.name !== p.id ? p.name : (fb || p.name || p.id);
      const opt = mk(p.id, label, p.authType === "oauth" ? "oauth" : "api_key", p.models.map((m) => m.id), p.baseUrl, p.api);
      return opt.models.length ? [opt] : [];
    }));
  }
  if (!settings || !mv) return [];
  const opts: MemoryKuloConnectionOption[] = [];
  if (!mv.gatewayDisabled && (settings.blocks.model.hasApiKey || (mv.gatewayModels?.length ?? 0) > 0)) {
    const label = mv.gatewayName?.trim() || t("默认 API 连接", "Default API connection");
    const gw = mk("kulo-gateway", label, "api_key", convIds(mv.gatewayModels), mv.baseUrl, mv.apiMode, defM);
    if (gw.models.length) opts.push(gw);
  }
  for (const cp of mv.customProviders ?? []) opts.push(mk(cp.id, cp.name || cp.id, "api_key", convIds(cp.models), cp.baseUrl, cp.api));
  return withLabels(opts);
}

export function initialMemoryModelsDraft(
  saved?: { model?: SvcModel; embeddings?: EmbModel; reranker?: RrModel },
  settings?: KuloSettingsView, providers?: ProviderCatalogItem[],
): MemoryModelsDraft {
  const init = <P extends string>(stage: RetrievalStage, s?: { provider?: P; model?: string; baseUrl?: string; connectionId?: string }) => {
    const p = (s?.provider ?? "onnx") as P;
    const raw = s?.model ?? (stageSpec(stage, p)?.[2] ?? "");
    return { p, m: p === "onnx" ? RETRIEVAL_STAGES[stage].norm(raw) : raw, u: s?.baseUrl ?? "", c: s?.connectionId ?? "" };
  };
  const e = init<EmbProv>("embeddings", saved?.embeddings);
  const r = init<RrProv>("reranker", saved?.reranker);
  const defDims = e.p === "onnx" && (!saved?.embeddings?.model || e.m === DEFAULT_ONNX_EMBEDDING_MODEL);
  const dims = saved?.embeddings?.dimensions !== undefined
    ? String(saved.embeddings.dimensions) : (defDims ? String(DEFAULT_ONNX_EMBEDDING_DIMENSIONS) : "");
  const ret = {
    embeddingsProvider: e.p, embeddingsConnectionId: e.c, embeddingsModel: e.m, embeddingsBaseUrl: e.u, embeddingsDimensions: dims,
    rerankerProvider: r.p, rerankerConnectionId: r.c, rerankerModel: r.m, rerankerBaseUrl: r.u,
  };
  if (saved?.model) {
    return { provider: saved.model.provider, connectionId: saved.model.connectionId ?? "", model: saved.model.model, baseUrl: saved.model.baseUrl ?? "", ...ret };
  }
  const conns = kuloMemoryConnections(settings, providers);
  const pref = settings?.blocks.model.value.defaultProvider;
  const chosen = conns.find((c) => c.id === pref && c.model) ?? conns.find((c) => Boolean(c.model)) ?? conns.find((c) => c.id === pref) ?? conns[0];
  return chosen
    ? { provider: "kulo", connectionId: chosen.id, model: chosen.model || chosen.models[0] || "", baseUrl: "", ...ret }
    : { provider: "openai", connectionId: "", model: "", baseUrl: "", ...ret };
}

function safeModelUrl(raw: string, label: string): string {
  const value = raw.trim();
  let u: URL;
  try { u = new URL(value); }
  catch { throw new Error(t(`请输入有效的${label}。`, `Enter a valid ${label}.`)); }
  if (!["http:", "https:"].includes(u.protocol) || u.username || u.password || u.search || u.hash) {
    throw new Error(t(`${label}不能包含凭据、查询参数或锚点。`, `${label} cannot include credentials, query parameters, or fragments.`));
  }
  return value.replace(/\/+$/, "");
}

function buildStage<S extends RetrievalStage>(stage: S, d: MemoryModelsDraft) {
  const cfg = RETRIEVAL_STAGES[stage];
  const provider = d[`${stage}Provider`];
  const spec = stageSpec(stage, provider);
  const rawUrl = d[`${stage}BaseUrl`];
  const baseUrl = spec?.[3] && rawUrl.trim() ? safeModelUrl(rawUrl, cfg.urlLabel()) : undefined;
  if (provider === "tei" && !baseUrl) throw new Error(cfg.teiErr());
  let dimensions: number | undefined;
  if (stage === "embeddings" && provider !== "tei" && d.embeddingsDimensions.trim()) {
    const n = Number(d.embeddingsDimensions.trim());
    if (!Number.isSafeInteger(n) || n < 32 || n > 8192) {
      throw new Error(t("向量维度必须为 32 到 8192 之间的整数。", "Embedding dimensions must be an integer between 32 and 8192."));
    }
    dimensions = n;
  }
  const trimmed = provider !== "tei" && provider !== "rrf" ? d[`${stage}Model`].trim() : "";
  const model = provider === "onnx" && trimmed ? cfg.norm(trimmed) : trimmed || undefined;
  const rawConn = d[`${stage}ConnectionId`].trim();
  const connectionId = spec?.[4] && rawConn ? rawConn : undefined;
  return {
    provider, ...(model ? { model } : {}), ...(baseUrl ? { baseUrl } : {}),
    ...(connectionId ? { connectionId } : {}), ...(dimensions !== undefined ? { dimensions } : {}),
  } as S extends "embeddings" ? EmbModel : RrModel;
}

export function buildMemoryModelsPayload(d: MemoryModelsDraft): { model: SvcModel; embeddings: EmbModel; reranker: RrModel } {
  const modelId = d.model.trim();
  if (!modelId) throw new Error(t("请选择或填写理解模型。", "Select or enter an understanding model."));
  if (d.provider === "kulo" && !d.connectionId.trim()) throw new Error(t("请选择已配置的模型来源。", "Select a configured model source."));
  const connId = d.connectionId.trim();
  const model: SvcModel = d.provider === "kulo"
    ? { provider: "kulo", connectionId: connId, model: modelId }
    : {
        provider: d.provider, model: modelId,
        ...(d.baseUrl.trim() ? { baseUrl: safeModelUrl(d.baseUrl, t("模型地址", "Model URL")) } : {}),
        ...(connId ? { connectionId: connId } : {}),
      };
  return { model, embeddings: buildStage("embeddings", d), reranker: buildStage("reranker", d) };
}

export const formatUnderstandingModelLabel = (m: SvcModel, conns: MemoryKuloConnectionOption[]) =>
  `${m.provider === "kulo" ? (conns.find((c) => c.id === m.connectionId)?.label ?? m.connectionId ?? "Kulo") : m.provider} / ${m.model}`;

const fmtStage = (st: RetrievalStage, s: { provider: string; model?: string; baseUrl?: string; dimensions?: number }) => {
  if (s.provider === "rrf") return t("关闭重排（RRF）", "Disabled (RRF)");
  if (s.provider === "tei") return `TEI · ${s.baseUrl ?? ""}`;
  return `${s.provider === "onnx" ? localOnnx() : s.provider} / ${s.model || stageSpec(st, s.provider)?.[2] || ""}${s.dimensions ? ` (${s.dimensions}d)` : ""}`;
};
export const formatEmbeddingsModelLabel = (e: EmbModel) => fmtStage("embeddings", e);
export const formatRerankerModelLabel = (r: RrModel) => fmtStage("reranker", r);

export function formatRetrievalDraftSummary(d: MemoryModelsDraft): string {
  const dims = Number(d.embeddingsDimensions.trim());
  const emb = fmtStage("embeddings", {
    provider: d.embeddingsProvider, model: d.embeddingsModel.trim(), baseUrl: d.embeddingsBaseUrl.trim(),
    dimensions: Number.isSafeInteger(dims) && dims > 0 ? dims : undefined,
  });
  const rr = fmtStage("reranker", { provider: d.rerankerProvider, model: d.rerankerModel.trim(), baseUrl: d.rerankerBaseUrl.trim() });
  return `${emb} · ${rr}`;
}

const kv = (o: Record<string, string | number | undefined>) =>
  Object.entries(o).flatMap(([k, v]) => (v !== undefined && v !== "" ? [`${k}: ${v}`] : [])).join(", ");

export function buildMemoryServicePrefillPrompt(input: {
  operation: "deploy" | "configure"; retry?: boolean; deviceName?: string;
  draft: MemoryModelsDraft; connections: MemoryKuloConnectionOption[];
}): string {
  const { model, embeddings: e, reranker: r } = buildMemoryModelsPayload(input.draft);
  const dev = input.deviceName?.trim();
  const suf = dev ? t(`（${dev}）`, ` on ${dev}`) : "";
  const match = model.provider === "kulo" ? input.connections.find((c) => c.id === model.connectionId) : undefined;
  const uEx = kv({ baseUrl: model.baseUrl, connectionId: model.connectionId });
  const kuloPfx = match?.label && match.label !== model.connectionId ? `${match.label} ` : "";
  const uLine = model.provider === "kulo"
    ? `${kuloPfx}(provider: kulo, connectionId: ${model.connectionId}) / ${model.model}`
    : `${model.provider} / ${model.model}${uEx ? ` (${uEx})` : ""}`;
  const fmt = (st: RetrievalStage, s: { provider: string; model?: string; baseUrl?: string; connectionId?: string; dimensions?: number }) => {
    if (s.provider === "rrf") return t("关闭重排 (provider: rrf)", "Disabled (provider: rrf)");
    if (s.provider === "tei") return `TEI (provider: tei, baseUrl: ${s.baseUrl})`;
    const meta = kv({ provider: s.provider, dimensions: s.dimensions, baseUrl: s.baseUrl, connectionId: s.connectionId });
    return `${s.provider === "onnx" ? `${localOnnx()} ` : ""}(${meta}) / ${s.model || stageSpec(st, s.provider)?.[2] || ""}`;
  };
  const tail = t(
    "，再按以下配置准备部署（待我确认后执行）：",
    ", then prepare deployment with these settings (wait for my confirmation before running):",
  );
  const header = input.operation === "configure"
    ? t(
        `请更新主机${suf} Hindsight 的模型配置（待我确认后执行）：`,
        `Update the host Hindsight model settings${suf} (wait for my confirmation before applying):`,
      )
    : input.retry
      ? `${t(
          `请重新在主机${suf}部署 Hindsight 记忆服务，先检查主机环境和上次失败原因`,
          `Retry deploying host Hindsight${suf}. Check the host environment and previous failure first`,
        )}${tail}`
      : `${t(
          `请在主机${suf}部署 Hindsight 记忆服务，先检查主机环境`,
          `Deploy host Hindsight${suf}. Check the host environment first`,
        )}${tail}`;
  return [
    header,
    t(`- 理解模型：${uLine}`, `- Understanding model: ${uLine}`),
    t(`- 向量模型：${fmt("embeddings", e)}`, `- Embedding model: ${fmt("embeddings", e)}`),
    t(`- 重排模型：${fmt("reranker", r)}`, `- Rerank model: ${fmt("reranker", r)}`),
  ].join("\n");
}
