import path from "node:path";
import type { CustomProviderApi } from "@kulo/protocol";
import { readBoundedResponseText } from "./core/http-client.js";
import { readJsonFile, writeJsonFileAtomic } from "./core/json-store.js";
import { asRecord, compact } from "./core/validation.js";
import { proxyFetch } from "./http-transport.js";
import {
  buildNormalizedCatalog, isValidModelMetadataCatalog, lookupModelInCatalog,
  type ModelMetadataCatalog, type ModelMetadataEntry,
} from "./model-metadata-parser.js";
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
interface RefreshResult {
  updated: boolean; fromCache: boolean; source: "remote" | "cache" | "bundled"; fetchedAt?: number; error?: string;
}

let cachedBundled: ModelMetadataCatalog | null = null;
function loadBundled(): ModelMetadataCatalog {
  if (cachedBundled) return cachedBundled;
  try {
    const parsed = JSON.parse(BUNDLED_MODEL_METADATA_SNAPSHOT_JSON) as unknown;
    if (isValidModelMetadataCatalog(parsed)) return (cachedBundled = parsed);
  } catch {}
  return (cachedBundled = { version: 1, generatedAt: 0, providers: {}, models: {} });
}

function mergeWebSearch(
  primary: Record<string, ModelMetadataEntry> | undefined,
  secondary: Record<string, ModelMetadataEntry> | undefined,
  addMissing: boolean,
) {
  const out: Record<string, ModelMetadataEntry> = addMissing ? { ...secondary, ...primary } : { ...primary };
  for (const [id, e] of Object.entries(secondary ?? {})) {
    if (e.webSearch && out[id] && !out[id]!.webSearch) out[id] = { ...out[id]!, webSearch: true };
  }
  return out;
}

export class KuloModelMetadataRegistry {
  readonly #o: ModelMetadataRegistryOptions;
  readonly #cachePath: string | undefined;
  #catalog: ModelMetadataCatalog | null = null;
  #source: "cache" | "bundled" = "bundled";
  #fetchedAt = 0;
  #etagM?: string;
  #etagL?: string;
  #inFlight: Promise<RefreshResult> | null = null;

  constructor(o: ModelMetadataRegistryOptions = {}) {
    this.#o = { ...o };
    this.#cachePath = o.stateDir ? path.join(o.stateDir, "model-registry-cache.json") : undefined;
  }

  #load(): ModelMetadataCatalog {
    if (this.#catalog) return this.#catalog;
    const bundled = loadBundled();
    const raw = this.#cachePath ? readJsonFile<unknown>(this.#cachePath, { onCorrupt: () => undefined }) : undefined;
    const p = asRecord(raw) as Partial<PersistedRegistryCache> | undefined;
    if (p?.version === 1 && typeof p.fetchedAt === "number" && Number.isFinite(p.fetchedAt)
      && isValidModelMetadataCatalog(p.catalog) && p.catalog.generatedAt >= bundled.generatedAt) {
      this.#source = "cache";
      this.#fetchedAt = p.fetchedAt;
      this.#etagM = typeof p.etagModelsDev === "string" ? p.etagModelsDev : undefined;
      this.#etagL = typeof p.etagLiteLLM === "string" ? p.etagLiteLLM : undefined;
      return (this.#catalog = p.catalog);
    }
    this.#source = "bundled";
    this.#fetchedAt = 0;
    return (this.#catalog = bundled);
  }

  #commit(catalog: ModelMetadataCatalog, at: number, etags: { m?: string; l?: string }, updated: boolean): RefreshResult {
    this.#catalog = catalog;
    if (updated) this.#source = "cache";
    this.#fetchedAt = at;
    if (etags.m !== undefined) this.#etagM = etags.m;
    if (etags.l !== undefined) this.#etagL = etags.l;
    if (this.#cachePath && (updated || this.#source === "cache")) {
      try {
        const rec: PersistedRegistryCache = compact({ version: 1 as const, fetchedAt: at, etagModelsDev: this.#etagM, etagLiteLLM: this.#etagL, catalog });
        writeJsonFileAtomic(this.#cachePath, rec, { mode: 0o644, fsync: false });
      } catch {}
    }
    return { updated, fromCache: !updated, source: updated ? "remote" : this.#source, fetchedAt: at };
  }

  getCatalog = () => this.#load();
  getCatalogInfo() {
    const c = this.#load();
    return { source: this.#source, generatedAt: c.generatedAt, fetchedAt: this.#fetchedAt, modelCount: Object.keys(c.models).length };
  }
  lookup = (modelId: string, options?: { preset?: string; api?: CustomProviderApi }) =>
    lookupModelInCatalog(this.#load(), modelId, options);

  async #fetchSource(url: string, etag: string | undefined, signal: AbortSignal) {
    const headers: Record<string, string> = { Accept: "application/json", "Cache-Control": "no-cache", ...(etag ? { "If-None-Match": etag } : {}) };
    try {
      const res = await (this.#o.fetcher ?? proxyFetch)(url, { method: "GET", headers, signal });
      const nextEtag = res.headers.get("etag") ?? etag;
      if (res.status === 304) return { status: "not_modified" as const, etag: nextEtag };
      if (!res.ok) return { status: "error" as const, error: `HTTP ${res.status}` };
      return { status: "ok" as const, data: JSON.parse(await readBoundedResponseText(res, MAX_REGISTRY_RESPONSE_BYTES)) as unknown, etag: nextEtag };
    } catch (e) {
      return { status: "error" as const, error: e instanceof Error ? e.message : String(e) };
    }
  }

  async refresh(options: { force?: boolean; signal?: AbortSignal } = {}): Promise<RefreshResult> {
    const cur = this.#load();
    const cached = (error?: string): RefreshResult => compact({ updated: false, fromCache: true, source: this.#source, fetchedAt: this.#fetchedAt, error });
    if (!options.force && this.#fetchedAt > 0 && Date.now() - this.#fetchedAt < (this.#o.refreshTtlMs ?? 15 * 60_000)) return cached();
    if (this.#inFlight) return this.#inFlight;
    const run = (async (): Promise<RefreshResult> => {
      const timeoutSig = AbortSignal.timeout(this.#o.timeoutMs ?? 4_000);
      const signal = options.signal ? AbortSignal.any([options.signal, timeoutSig]) : timeoutSig;
      const [mRes, lRes] = await Promise.all([
        this.#fetchSource(this.#o.modelsDevUrl ?? DEFAULT_MODELS_DEV_URL, options.force ? undefined : this.#etagM, signal),
        this.#fetchSource(this.#o.liteLLMUrl ?? DEFAULT_LITELLM_URL, options.force ? undefined : this.#etagL, signal),
      ]);
      const now = Date.now();
      const lTag = lRes.status === "ok" || lRes.status === "not_modified" ? lRes.etag : undefined;
      if (mRes.status === "not_modified" && lRes.status !== "ok") return this.#commit(cur, now, { m: mRes.etag, l: lTag }, false);
      if (mRes.status === "ok") {
        const next = buildNormalizedCatalog(mRes.data, lRes.status === "ok" ? lRes.data : undefined, now);
        if (!Object.keys(next.providers).length && !Object.keys(next.models).length) return cached("Empty model metadata response");
        if (lRes.status !== "ok") {
          for (const [pid, prev] of Object.entries(cur.providers)) if (next.providers[pid]) next.providers[pid] = mergeWebSearch(next.providers[pid], prev, false);
          next.models = mergeWebSearch(next.models, cur.models, false);
        }
        return this.#commit(next, now, { m: mRes.etag, l: lTag }, true);
      }
      if (lRes.status === "ok") {
        const lite = buildNormalizedCatalog({}, lRes.data, now);
        if (Object.keys(lite.models).length) {
          const providers = Object.fromEntries([...new Set([...Object.keys(cur.providers), ...Object.keys(lite.providers)])]
            .map((pid) => [pid, mergeWebSearch(cur.providers[pid], lite.providers[pid], true)]));
          return this.#commit({ version: 1, generatedAt: now, providers, models: mergeWebSearch(cur.models, lite.models, true) }, now, { l: lTag }, true);
        }
      }
      return cached(mRes.status === "error" ? mRes.error : undefined);
    })().finally(() => void (this.#inFlight = null));
    return (this.#inFlight = run);
  }
}
