import path from "node:path";
import type { CustomProviderApi } from "@kulo/protocol";
import { readBoundedResponseText } from "./core/http-client.js";
import { readJsonFile, writeJsonFileAtomic } from "./core/json-store.js";
import { asRecord, compact } from "./core/validation.js";
import { proxyFetch } from "./http-transport.js";
import { buildNormalizedCatalog, isValidModelMetadataCatalog, lookupModelInCatalog, type ModelMetadataCatalog, type ModelMetadataEntry } from "./model-metadata-parser.js";
import { BUNDLED_MODEL_METADATA_SNAPSHOT_JSON } from "./model-metadata-snapshot.js";

const DEFAULT_MODELS_DEV_URL = "https://models.dev/api.json";
const DEFAULT_LITELLM_URL = "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
const MAX_REGISTRY_RESPONSE_BYTES = 16 * 1024 * 1024;

interface PersistedRegistryCache {
  version: 1; fetchedAt: number; etagModelsDev?: string; etagLiteLLM?: string; catalog: ModelMetadataCatalog;
}
export interface ModelMetadataRegistryOptions {
  stateDir?: string; fetcher?: typeof fetch; modelsDevUrl?: string;
  liteLLMUrl?: string; refreshTtlMs?: number; timeoutMs?: number;
}
interface ModelMetadataRefreshResult {
  updated: boolean; fromCache: boolean; source: "remote" | "cache" | "bundled"; fetchedAt?: number; error?: string;
}

let cachedBundledCatalog: ModelMetadataCatalog | null = null;
function loadBundledCatalog(): ModelMetadataCatalog {
  if (cachedBundledCatalog) return cachedBundledCatalog;
  try {
    const parsed = JSON.parse(BUNDLED_MODEL_METADATA_SNAPSHOT_JSON) as unknown;
    if (isValidModelMetadataCatalog(parsed)) return (cachedBundledCatalog = parsed);
  } catch {}
  return (cachedBundledCatalog = { version: 1, generatedAt: 0, providers: {}, models: {} });
}

function mergeWebSearchBucket(primary: Record<string, ModelMetadataEntry> | undefined, secondary: Record<string, ModelMetadataEntry> | undefined, addMissing: boolean) {
  const out: Record<string, ModelMetadataEntry> = addMissing ? { ...secondary, ...primary } : { ...primary };
  for (const [id, e] of Object.entries(secondary ?? {})) if (e.webSearch && out[id] && !out[id]!.webSearch) out[id] = { ...out[id]!, webSearch: true };
  return out;
}

export class KuloModelMetadataRegistry {
  readonly #cachePath: string | undefined;
  readonly #fetcher: typeof fetch;
  readonly #modelsDevUrl: string;
  readonly #liteLLMUrl: string;
  readonly #refreshTtlMs: number;
  readonly #timeoutMs: number;
  #catalog: ModelMetadataCatalog | null = null;
  #source: "cache" | "bundled" = "bundled";
  #fetchedAt = 0;
  #etagModelsDev?: string;
  #etagLiteLLM?: string;
  #inFlight: Promise<ModelMetadataRefreshResult> | null = null;

  constructor(options: ModelMetadataRegistryOptions = {}) {
    this.#cachePath = options.stateDir ? path.join(options.stateDir, "model-registry-cache.json") : undefined;
    this.#fetcher = options.fetcher ?? proxyFetch;
    this.#modelsDevUrl = options.modelsDevUrl ?? DEFAULT_MODELS_DEV_URL;
    this.#liteLLMUrl = options.liteLLMUrl ?? DEFAULT_LITELLM_URL;
    this.#refreshTtlMs = options.refreshTtlMs ?? 15 * 60 * 1000;
    this.#timeoutMs = options.timeoutMs ?? 4_000;
  }

  #ensureLoaded(): ModelMetadataCatalog {
    if (this.#catalog) return this.#catalog;
    const bundled = loadBundledCatalog();
    if (this.#cachePath) {
      const p = asRecord(readJsonFile<unknown>(this.#cachePath, { onCorrupt: () => undefined })) as Partial<PersistedRegistryCache> | undefined;
      if (p?.version === 1 && typeof p.fetchedAt === "number" && Number.isFinite(p.fetchedAt)
        && isValidModelMetadataCatalog(p.catalog) && p.catalog.generatedAt >= bundled.generatedAt) {
        this.#catalog = p.catalog; this.#source = "cache"; this.#fetchedAt = p.fetchedAt;
        this.#etagModelsDev = typeof p.etagModelsDev === "string" ? p.etagModelsDev : undefined;
        this.#etagLiteLLM = typeof p.etagLiteLLM === "string" ? p.etagLiteLLM : undefined;
        return this.#catalog;
      }
    }
    this.#catalog = bundled; this.#source = "bundled"; this.#fetchedAt = 0;
    return this.#catalog;
  }

  #commitCatalog(catalog: ModelMetadataCatalog, completedAt: number, etags: { m?: string; l?: string }, updated: boolean): ModelMetadataRefreshResult {
    this.#catalog = catalog;
    if (updated) this.#source = "cache";
    this.#fetchedAt = completedAt;
    if (etags.m !== undefined) this.#etagModelsDev = etags.m;
    if (etags.l !== undefined) this.#etagLiteLLM = etags.l;
    if (this.#cachePath && (updated || this.#source === "cache")) {
      try {
        writeJsonFileAtomic(this.#cachePath, compact({
          version: 1 as const, fetchedAt: this.#fetchedAt, etagModelsDev: this.#etagModelsDev, etagLiteLLM: this.#etagLiteLLM, catalog,
        }) satisfies PersistedRegistryCache, { mode: 0o644, fsync: false });
      } catch {}
    }
    return { updated, fromCache: !updated, source: updated ? "remote" : this.#source, fetchedAt: this.#fetchedAt };
  }

  getCatalog(): ModelMetadataCatalog { return this.#ensureLoaded(); }
  getCatalogInfo() {
    const catalog = this.#ensureLoaded();
    return { source: this.#source, generatedAt: catalog.generatedAt, fetchedAt: this.#fetchedAt, modelCount: Object.keys(catalog.models).length };
  }
  lookup(modelId: string, options?: { preset?: string; api?: CustomProviderApi }) {
    return lookupModelInCatalog(this.#ensureLoaded(), modelId, options);
  }

  async #fetchSource(url: string, etag: string | undefined, signal: AbortSignal): Promise<
    { status: "ok"; data: unknown; etag?: string } | { status: "not_modified"; etag?: string } | { status: "error"; error: string }
  > {
    const headers: Record<string, string> = { Accept: "application/json", "Cache-Control": "no-cache", ...(etag ? { "If-None-Match": etag } : {}) };
    try {
      const res = await this.#fetcher(url, { method: "GET", headers, signal });
      const nextEtag = res.headers.get("etag") ?? etag;
      if (res.status === 304) return { status: "not_modified", etag: nextEtag };
      if (!res.ok) return { status: "error", error: `HTTP ${res.status}` };
      return { status: "ok", data: JSON.parse(await readBoundedResponseText(res, MAX_REGISTRY_RESPONSE_BYTES)) as unknown, etag: nextEtag };
    } catch (error) {
      return { status: "error", error: error instanceof Error ? error.message : String(error) };
    }
  }

  async refresh(options: { force?: boolean; signal?: AbortSignal } = {}): Promise<ModelMetadataRefreshResult> {
    const current = this.#ensureLoaded();
    if (!options.force && this.#fetchedAt > 0 && Date.now() - this.#fetchedAt < this.#refreshTtlMs) {
      return { updated: false, fromCache: true, source: this.#source, fetchedAt: this.#fetchedAt };
    }
    if (this.#inFlight) return this.#inFlight;
    const run = (async (): Promise<ModelMetadataRefreshResult> => {
      const timeoutSig = AbortSignal.timeout(this.#timeoutMs);
      const signal = options.signal ? AbortSignal.any([options.signal, timeoutSig]) : timeoutSig;
      const [mRes, lRes] = await Promise.all([
        this.#fetchSource(this.#modelsDevUrl, options.force ? undefined : this.#etagModelsDev, signal),
        this.#fetchSource(this.#liteLLMUrl, options.force ? undefined : this.#etagLiteLLM, signal),
      ]);
      const now = Date.now();
      if (mRes.status === "not_modified" && lRes.status !== "ok") {
        return this.#commitCatalog(current, now, { m: mRes.etag, l: lRes.status === "not_modified" ? lRes.etag : undefined }, false);
      }
      if (mRes.status === "ok") {
        const next = buildNormalizedCatalog(mRes.data, lRes.status === "ok" ? lRes.data : undefined, now);
        if (!Object.keys(next.providers).length && !Object.keys(next.models).length) {
          return { updated: false, fromCache: true, source: this.#source, fetchedAt: this.#fetchedAt, error: "Empty model metadata response" };
        }
        if (lRes.status !== "ok") {
          for (const [pid, prev] of Object.entries(current.providers)) if (next.providers[pid]) next.providers[pid] = mergeWebSearchBucket(next.providers[pid], prev, false);
          next.models = mergeWebSearchBucket(next.models, current.models, false);
        }
        return this.#commitCatalog(next, now, { m: mRes.etag, l: lRes.status === "ok" || lRes.status === "not_modified" ? lRes.etag : undefined }, true);
      }
      if (lRes.status === "ok") {
        const lite = buildNormalizedCatalog({}, lRes.data, now);
        if (Object.keys(lite.models).length) {
          const providers: Record<string, Record<string, ModelMetadataEntry>> = {};
          for (const pid of new Set([...Object.keys(current.providers), ...Object.keys(lite.providers)])) {
            providers[pid] = mergeWebSearchBucket(current.providers[pid], lite.providers[pid], true);
          }
          return this.#commitCatalog({ version: 1, generatedAt: now, providers, models: mergeWebSearchBucket(current.models, lite.models, true) }, now, { l: lRes.etag }, true);
        }
      }
      return { updated: false, fromCache: true, source: this.#source, fetchedAt: this.#fetchedAt, error: mRes.status === "error" ? mRes.error : undefined };
    })().finally(() => { this.#inFlight = null; });
    return (this.#inFlight = run);
  }
}
