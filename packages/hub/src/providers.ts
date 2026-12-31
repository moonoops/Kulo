import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  createModels, createProvider, isModelType,
  type Api, type AuthInteraction, type Credential, type CredentialInfo, type CredentialStore,
  type Model, type ModelsStore, type ModelsStoreEntry, type MutableModels, type Provider,
  type ProviderHeaders, type ProviderStreams, type RefreshModelsContext,
} from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { azureOpenAIResponsesApi } from "@earendil-works/pi-ai/api/azure-openai-responses.lazy";
import { bedrockConverseStreamApi } from "@earendil-works/pi-ai/api/bedrock-converse-stream.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { googleVertexApi } from "@earendil-works/pi-ai/api/google-vertex.lazy";
import { mistralConversationsApi } from "@earendil-works/pi-ai/api/mistral-conversations.lazy";
import { openAICodexResponsesApi } from "@earendil-works/pi-ai/api/openai-codex-responses.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { piMessagesApi } from "@earendil-works/pi-ai/api/pi-messages.lazy";
import { registerLazyBedrockProvider } from "@earendil-works/pi-ai/lazy-bedrock-provider";
import { registerLazyOAuthFlows } from "@earendil-works/pi-ai/lazy-oauth";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import * as P from "@kulo/protocol";
import { DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_TOKENS, effectiveContextWindow, normalizeProviderBaseUrl, tokenLimit, type KuloModelConfig } from "./config.js";
import { cloneJson, readJsonFile, SerialQueue, writeJsonFileAtomic } from "./core/json-store.js";
import { compact, isRecord } from "./core/validation.js";
import { LOCAL_KEYLESS_SYNTHETIC_API_KEY, supportsKeylessLocalModel } from "./local-model-endpoint.js";
import * as MP from "./model-metadata-parser.js";
import { KuloModelMetadataRegistry, type ModelMetadataRegistryOptions } from "./model-metadata-registry.js";
import * as PC from "./provider-connections.js";
import { fetchLiveProviderModels, supportsApiModelDiscovery, type RawDiscoveredModel } from "./provider-discovery.js";
import { OAuthAccountIdentityTracker } from "./oauth-account-identity.js";
import { newOAuthAccountId, oauthAccountBase, oauthAccountName, oauthAccountProvider, withOAuthAccountNames } from "./subscription-accounts.js";
import { withSubscriptionCatalog } from "./subscription-catalog.js";
import { withGoSessions } from "./opencode-go.js";
import { VERTEX_PUBLIC_CATALOG_URL } from "./vertex-public-catalog.js";

export {
  localizeOAuthError, localizeOAuthProgress, localizeOAuthPrompt,
  MAINSTREAM_PROVIDER_PRESETS, nonChatConfigToProviderModelItem,
  serializeProviderCatalogItem, toProviderModelItem,
  type MainstreamProviderPreset,
} from "./provider-connections.js";
export const API_KEY_ORIGIN_ENV = "KULO_API_KEY_ORIGIN";

let lazyRegistered = false;
const GW_ID = PC.KULO_GATEWAY_PROVIDER_ID;
const FEATURED_RANK = new Map<string, number>([
  GW_ID, "openai", "openai-codex", "anthropic", "google", "github-copilot",
  "deepseek", "openrouter", "xai", "kimi-coding", "meta", "radius", "moonshotai-cn", "moonshotai",
  "minimax-cn", "minimax", "zai-coding-cn", "zai", "qwen-token-plan-cn", "qwen-token-plan", "groq", "mistral",
].map((id, i) => [id, i]));

const API_STREAM_FACTORIES: Record<P.CustomProviderApi, () => ProviderStreams> = {
  "openai-completions": openAICompletionsApi, "openai-responses": openAIResponsesApi,
  "anthropic-messages": anthropicMessagesApi, "mistral-conversations": mistralConversationsApi,
  "azure-openai-responses": azureOpenAIResponsesApi, "openai-codex-responses": openAICodexResponsesApi,
  "bedrock-converse-stream": bedrockConverseStreamApi, "pi-messages": piMessagesApi,
  "google-generative-ai": googleGenerativeAIApi,
  "google-vertex": googleVertexApi,
};
const allApiStreams = () =>
  Object.fromEntries(P.CUSTOM_PROVIDER_APIS.map((a) => [a, API_STREAM_FACTORIES[a]()])) as Record<P.CustomProviderApi, ProviderStreams>;

const loadJsonMap = <T>(file: string): Record<string, T> => {
  const raw = readJsonFile<unknown>(file, { fallback: {}, onCorrupt: () => ({}) });
  return isRecord(raw) ? (raw as Record<string, T>) : {};
};
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const makeSignal = () => {
  let fire: (() => void) | null = null;
  const promise = new Promise<void>((r) => { fire = r; });
  return { promise, trigger: () => { const fn = fire; fire = null; fn?.(); } };
};
const vertexUrl = (api: P.CustomProviderApi, baseUrl: string, v: { vertexProject?: string; vertexLocation?: string }) =>
  api === "google-vertex" ? P.buildVertexModelBaseUrl(baseUrl, v) : baseUrl;

export class FileCredentialStore implements CredentialStore {
  readonly #file: string;
  #cache: Record<string, Credential> | null = null;
  readonly #queues = new Map<string, SerialQueue>();
  readonly #writes = new SerialQueue();

  constructor(filePath: string) { this.#file = filePath; }
  #load() { return (this.#cache ??= loadJsonMap<Credential>(this.#file)); }
  #enqueue<T>(id: string, work: () => Promise<T>) {
    let q = this.#queues.get(id);
    if (!q) { q = new SerialQueue(); this.#queues.set(id, q); }
    return q.run(work).finally(() => { if (!q!.pending && this.#queues.get(id) === q) this.#queues.delete(id); });
  }
  #persist(next: Record<string, Credential>) {
    return this.#writes.run(() => writeJsonFileAtomic(this.#file, next, { mode: 0o600, pretty: true }));
  }

  async read(id: string) { const e = this.#load()[id]; return e ? cloneJson(e) : undefined; }
  async list(): Promise<readonly CredentialInfo[]> {
    return Object.entries(this.#load()).map(([providerId, c]) => ({ providerId, type: c.type }));
  }
  modify(id: string, fn: (cur: Credential | undefined) => Promise<Credential | undefined>) {
    return this.#enqueue(id, async () => {
      const m = this.#load();
      const cur = m[id] ? cloneJson(m[id]!) : undefined;
      const next = await fn(cur);
      if (next === undefined) return cur;
      m[id] = cloneJson(next);
      await this.#persist(m);
      return cloneJson(next);
    });
  }
  delete(id: string) {
    return this.#enqueue(id, async () => {
      const m = this.#load();
      if (Object.hasOwn(m, id)) { delete m[id]; await this.#persist(m); }
    });
  }
}

export class FileModelsStore implements ModelsStore {
  readonly #file: string;
  #cache: Record<string, ModelsStoreEntry> | null = null;
  constructor(filePath: string) { this.#file = filePath; }
  #load() { return (this.#cache ??= loadJsonMap<ModelsStoreEntry>(this.#file)); }
  #save(m: Record<string, ModelsStoreEntry>) { writeJsonFileAtomic(this.#file, m, { mode: 0o644, pretty: true }); }
  async read(id: string) { const e = this.#load()[id]; return e ? cloneJson(e) : undefined; }
  // Re-registering a provider on settings changes must not lose a narrower
  // server limit. Cached effective windows include past user choices, so read
  // only explicit route ceilings for the same endpoint and protocol.
  inputLimits(id: string, url: string, apiFor: (model: string) => P.CustomProviderApi) {
    const result = new Map<string, number>();
    const rows = this.#load()[id]?.models;
    if (Array.isArray(rows)) for (const m of rows) {
      const ceiling = tokenLimit(m?.maxInputTokens);
      if (ceiling && m.provider === id && m.baseUrl === url && typeof m.id === "string" && m.api === apiFor(m.id)) result.set(m.id, ceiling);
    }
    return result;
  }
  async write(id: string, entry: ModelsStoreEntry) { const m = this.#load(); m[id] = cloneJson(entry); this.#save(m); }
  async delete(id: string) { const m = this.#load(); if (Object.hasOwn(m, id)) { delete m[id]; this.#save(m); } }
}

function getOrCreateDeviceId(stateDir: string): string {
  const file = path.join(stateDir, "device-id");
  try { const v = fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : ""; if (v) return v; } catch {}
  const fresh = crypto.randomUUID();
  try { fs.mkdirSync(stateDir, { recursive: true }); fs.writeFileSync(file, `${fresh}\n`, { encoding: "utf8", mode: 0o600 }); } catch {}
  return fresh;
}

function apiKeyForOrigin(cred: Credential | undefined, baseUrl: string): string | undefined {
  if (cred?.type !== "api_key") return undefined;
  const origin = PC.getOriginSafe(baseUrl);
  return origin !== null && cred.env?.[API_KEY_ORIGIN_ENV] === origin ? cred.key : undefined;
}

interface InternalOAuthSession {
  sessionId: string; providerId: string; status: "pending" | "completed" | "failed" | "cancelled";
  catalog?: AbortController;
  authUrl?: string; instructions?: string;
  deviceCode?: { userCode: string; verificationUri: string; expiresInSeconds?: number };
  infoMessages: string[]; progressMessage?: string; prompt?: P.OAuthPromptView;
  resolvePrompt?: (v: string) => void; rejectPrompt?: (e: Error) => void;
  error?: string; abortController: AbortController; createdAt: number; notifyUpdate?: () => void;
}

export class KuloProviderManager {
  /** User-driven account replacement, distinct from SDK token refresh. */
  beforeAccountChange?: (id: string) => Promise<void>;
  readonly stateDir: string;
  readonly credentials: CredentialStore;
  readonly modelsStore: FileModelsStore;
  readonly metadataRegistry: KuloModelMetadataRegistry;
  readonly models: MutableModels;
  readonly #nativeBuiltins = new Map<string, Provider<Api>>();
  readonly #builtinTemplates = new Map<string, readonly Model<Api>[]>();
  readonly #subSnapshots = new Map<string, string>();
  readonly #customMeta = new Map<string, P.CustomProviderConfig>();
  readonly #oauthSessions = new Map<string, InternalOAuthSession>();
  readonly #liveCatalogs = new Map<string, { ids: ReadonlySet<string>; models?: readonly Model<Api>[] }>();
  readonly #restoredSubscriptions = new Set<string>();
  #initialRefresh?: Promise<void>;
  readonly #refreshRevs = new Map<string, number>();
  readonly #accountIdentity = new OAuthAccountIdentityTracker();
  #cfg: KuloModelConfig | null = null;
  #roles: Record<string, P.RolePreset> = {};
  #offlineRestored = false;
  #gwEnvBaseUrl: string | null = null;

  constructor(options: {
    stateDir: string; credentials?: CredentialStore;
    metadataRegistry?: KuloModelMetadataRegistry; metadataRegistryOptions?: ModelMetadataRegistryOptions;
  }) {
    if (!lazyRegistered) { registerLazyOAuthFlows(); registerLazyBedrockProvider(); lazyRegistered = true; }
    this.stateDir = options.stateDir;
    this.credentials = options.credentials ?? new FileCredentialStore(path.join(this.stateDir, "credentials.json"));
    this.modelsStore = new FileModelsStore(path.join(this.stateDir, "models-cache.json"));
    this.metadataRegistry = options.metadataRegistry ?? new KuloModelMetadataRegistry({ stateDir: this.stateDir, ...options.metadataRegistryOptions });
    const credentials = withOAuthAccountNames(this.credentials, (id) => oauthAccountBase(id) ? this.#nativeBuiltins.get(id)?.name : undefined);
    this.models = createModels({ credentials, modelsStore: this.modelsStore, identity: { attribution: null } });
    for (const p of builtinProviders()) this.#registerBuiltin(withGoSessions(p));
  }

  #registerBuiltin(p: Provider<Api>) {
    this.#builtinTemplates.set(p.id, p.getModels());
    const native: Provider<Api> = p.refreshModels ? {
      ...p,
      refreshModels: async (ctx: RefreshModelsContext) => {
        let published: ReadonlySet<string> | undefined;
        await p.refreshModels!({
          ...ctx,
          publish: async (pub) => {
            const ok = await ctx.publish(pub);
            if (ok && pub.persist?.models) published = new Set(pub.persist.models.map((m) => m.id));
            return ok;
          },
        });
        if (ctx.allowNetwork && !ctx.signal.aborted && published) {
          this.#liveCatalogs.set(p.id, { ids: published });
          this.#recordRefresh(p.id);
        }
      },
    } : withSubscriptionCatalog(p, () => this.#liveCatalogs.get(p.id)?.models, (models) => {
      this.#liveCatalogs.set(p.id, { ids: new Set(models.map(m => m.id)), models });
      this.#recordRefresh(p.id);
    });
    this.#nativeBuiltins.set(p.id, native);
    this.models.setProvider(native);
  }

  #forgetAccount(id: string) {
    this.models.deleteProvider(id);
    this.#nativeBuiltins.delete(id);
    this.#builtinTemplates.delete(id);
    this.#subSnapshots.delete(id);
    this.#liveCatalogs.delete(id);
    this.#restoredSubscriptions.delete(id);
    this.#refreshRevs.delete(id); this.#accountIdentity.reset(id);
  }

  #setAccountName(id: string, name: string) {
    this.#nativeBuiltins.set(id, { ...this.#nativeBuiltins.get(id)!, name });
    this.models.setProvider({ ...this.#requireProvider(id), name });
  }

  #recordRefresh(id: string) { this.#refreshRevs.set(id, (this.#refreshRevs.get(id) ?? 0) + 1); }
  async #forceRefresh(id: string, cancel?: AbortSignal) {
    this.#restoredSubscriptions.delete(id);
    const timeout = AbortSignal.timeout(30_000);
    return this.models.refresh({ providers: [id], allowNetwork: true, force: true, signal: cancel ? AbortSignal.any([cancel, timeout]) : timeout });
  }

  async restoreOfflineCache() {
    if (this.#offlineRestored) return;
    for (const { providerId: id, type } of await this.credentials.list()) {
      if (type !== "oauth") continue;
      const base = oauthAccountBase(id);
      const native = this.#nativeBuiltins.get(base ?? id);
      if (!native?.auth.oauth) continue;
      const name = oauthAccountName(await this.credentials.read(id));
      if (base) this.#registerBuiltin(oauthAccountProvider(id, name || native.name));
      else if (name) this.#setAccountName(id, name);
      if (native.refreshModels) this.#restoredSubscriptions.add(id);
    }
    this.#syncSubscriptionModels(this.#cfg?.subscriptionModels);
    this.#offlineRestored = true;
    await this.models.refresh({ allowNetwork: false }).catch(() => undefined);
  }

  async bindLegacyApiKeyOrigins(cfg: KuloModelConfig) {
    const endpoints: [string, string][] = [
      [GW_ID, cfg.baseUrl],
      ...cfg.customProviders.filter((cp) => !this.#nativeBuiltins.has(cp.id) && !oauthAccountBase(cp.id) && cp.id !== GW_ID).map((cp): [string, string] => [cp.id, cp.baseUrl]),
    ];
    for (const [id, baseUrl] of endpoints) {
      const origin = PC.getOriginSafe(baseUrl);
      if (!origin) continue;
      const stored = await this.credentials.read(id);
      if (stored?.type !== "api_key" || stored.env?.[API_KEY_ORIGIN_ENV]) continue;
      await this.credentials.modify(id, async (cur) =>
        cur?.type === "api_key" && !cur.env?.[API_KEY_ORIGIN_ENV] ? { ...cur, env: { ...cur.env, [API_KEY_ORIGIN_ENV]: origin } } : cur,
      );
    }
  }

  #gatewayApiKey(cred: Credential | undefined, baseUrl: string) {
    const stored = apiKeyForOrigin(cred, baseUrl);
    if (stored) return { key: stored, source: "已保存密钥" };
    if (this.#cfg?.apiKey && PC.isSameOrigin(this.#cfg.baseUrl, baseUrl)) return { key: this.#cfg.apiKey, source: "网关配置密钥" };
    if (this.#gwEnvBaseUrl && PC.isSameOrigin(this.#gwEnvBaseUrl, baseUrl)) {
      const key = process.env.KULO_API_KEY?.trim() || process.env.OPENAI_API_KEY?.trim();
      if (key) return { key, source: "环境变量" };
    }
    return undefined;
  }

  syncProviders(cfg: KuloModelConfig, roles: Record<string, P.RolePreset>) {
    PC.validateSubscriptionModelTemplates(cfg.subscriptionModels);
    this.#gwEnvBaseUrl ??= cfg.baseUrl;
    this.#cfg = cfg;
    this.#roles = roles;
    const cw = cfg.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
    this.#syncSubscriptionModels(cfg.subscriptionModels);

    if (Boolean(cfg.gatewayDisabled) && PC.effectiveDefaultProvider(cfg) !== GW_ID) {
      this.models.deleteProvider(GW_ID);
    } else {
      const gwUrl = vertexUrl(cfg.apiMode, cfg.baseUrl, cfg);
      const gwMap = new Map((cfg.gatewayModels ?? []).map((m) => [m.id, m]));
      const gwIds = PC.collectConfiguredModelIds(cfg, roles, GW_ID, cfg.gatewayModels);
      this.#registerApiProvider({
        id: GW_ID, name: cfg.gatewayName?.trim() || "默认兼容网关", api: cfg.apiMode,
        baseUrl: cfg.baseUrl, modelBaseUrl: gwUrl, apiKeyLabel: "KULO_API_KEY", cw,
        models: [...gwIds].map((id) => gwMap.get(id) ?? { id }), allStreams: true, isGateway: true,
        resolveAuth: (cred) => {
          const r = this.#gatewayApiKey(cred, cfg.baseUrl);
          return r ? { auth: { apiKey: r.key, baseUrl: gwUrl }, env: { [API_KEY_ORIGIN_ENV]: PC.getOriginSafe(cfg.baseUrl)! }, source: r.source } : undefined;
        },
      });
    }

    const nextIds = new Set((cfg.customProviders ?? []).map((cp) => cp.id));
    for (const prev of this.#customMeta.keys()) if (!nextIds.has(prev) && !this.#nativeBuiltins.has(prev) && prev !== GW_ID) this.models.deleteProvider(prev);
    this.#customMeta.clear();

    for (const cp of cfg.customProviders ?? []) {
      if (this.#nativeBuiltins.has(cp.id) || oauthAccountBase(cp.id) || cp.id === GW_ID) continue;
      const baseUrl = normalizeProviderBaseUrl(cp.baseUrl, cp.api);
      const modelBaseUrl = vertexUrl(cp.api, baseUrl, cp);
      this.#customMeta.set(cp.id, { ...cp, baseUrl, ...(cp.api === "google-vertex" ? P.normalizeVertexConfig(cp) : undefined) });
      const byId = new Map<string, P.CustomModelConfig>(cp.models.map((m) => [m.id, m]));
      for (const id of PC.collectConfiguredModelIds(cfg, roles, cp.id, cp.models)) if (!byId.has(id)) byId.set(id, { id });
      const pm = cp.preset ? PC.PRESET_BY_ID.get(cp.preset) : undefined;
      const multiApi = pm?.builtinId && pm.supportedApis && PC.isSameOrigin(baseUrl, pm.baseUrl)
        ? new Map((this.#builtinTemplates.get(pm.builtinId) ?? []).map((t) => [t.id.toLowerCase(), t])) : undefined;
      const resolveApi = (id: string): P.CustomProviderApi => {
        const hit = multiApi?.get(id.toLowerCase())?.api;
        return hit && (P.CUSTOM_PROVIDER_APIS as readonly string[]).includes(hit) ? hit as P.CustomProviderApi : cp.api;
      };
      this.#registerApiProvider({
        id: cp.id, name: cp.name, api: cp.api, baseUrl, modelBaseUrl, preset: cp.preset,
        apiKeyLabel: `${cp.name} API Key`, cw, models: [...byId.values()], resolveApi, allStreams: Boolean(multiApi),
        resolveAuth: (cred) => {
          const key = apiKeyForOrigin(cred, baseUrl);
          if (key) return { auth: { apiKey: key, baseUrl: modelBaseUrl }, env: cred?.type === "api_key" ? cred.env : undefined, source: "已保存密钥" };
          if (cp.authMode === "none" && supportsKeylessLocalModel(baseUrl, cp.api)) {
            return { auth: { apiKey: LOCAL_KEYLESS_SYNTHETIC_API_KEY, baseUrl: modelBaseUrl }, source: "本地免密服务" };
          }
          return undefined;
        },
      });
    }
  }

  #registerApiProvider(spec: {
    id: string; name: string; api: P.CustomProviderApi; baseUrl: string; modelBaseUrl: string;
    preset?: string; apiKeyLabel: string; cw: number; models: P.CustomModelConfig[];
    resolveApi?: (id: string) => P.CustomProviderApi; allStreams: boolean; isGateway?: boolean;
    resolveAuth: (c: Credential | undefined) => { auth: { apiKey: string; baseUrl: string }; env?: Record<string, string>; source: string } | undefined;
  }) {
    const apiFor = spec.resolveApi ?? (() => spec.api);
    // Older saved models may predate input ceilings. A registry match may
    // narrow the working window, but must not become a cached route limit.
    const makeEntry = (m: P.CustomModelConfig, url = spec.modelBaseUrl, fallback = spec.cw) => {
      const api = apiFor(m.id);
      const input = m.maxInputTokens === undefined && m.contextWindow !== undefined
        ? tokenLimit(this.metadataRegistry.lookup(m.id, { preset: spec.preset, api })?.maxInputTokens) : undefined;
      const entry = input && input < m.contextWindow! ? { ...m, contextWindow: input } : m;
      return PC.createCustomModelEntry(spec.id, url, api, entry, fallback);
    };
    const configuredModels = () => {
      const cached = this.modelsStore.inputLimits(spec.id, spec.modelBaseUrl, apiFor);
      return new Map(spec.models.map(m => {
        const ceiling = cached.get(m.id);
        return [m.id, ceiling ? { ...m, maxInputTokens: Math.min(m.maxInputTokens ?? ceiling, ceiling) } : m];
      }));
    };
    const headers: ProviderHeaders | undefined = spec.api === "anthropic-messages" ? { "anthropic-version": "2023-06-01" } : undefined;
    const provider = createProvider({
      id: spec.id, name: spec.name, baseUrl: spec.baseUrl, ...(headers ? { headers } : {}),
      auth: { apiKey: { name: spec.apiKeyLabel, resolve: async ({ credential }) => spec.resolveAuth(credential) } },
      models: [...configuredModels().values()].filter(P.isConversationModel).map(m => makeEntry(m)),
      fetchModels: async (ctx) => {
        const live = this.#cfg;
        const effUrl = spec.isGateway && live ? live.baseUrl : spec.baseUrl;
        const effApi = spec.isGateway && live ? live.apiMode : spec.api;
        const effModelUrl = spec.isGateway && live ? vertexUrl(effApi, effUrl, live) : spec.modelBaseUrl;
        const key = effApi === "google-vertex" && P.isOfficialVertexBaseUrl(effUrl) ? undefined : apiKeyForOrigin(ctx.credential, effUrl);
        const discovered = await fetchLiveProviderModels({ baseUrl: effUrl, api: effApi, apiKey: key, ...(spec.preset ? { preset: spec.preset } : {}), signal: ctx.signal });
        this.#recordRefresh(spec.id);
        const cw = live?.contextWindow ?? spec.cw;
        const merged = configuredModels();
        for (const m of discovered) {
          const selected = merged.get(m.id) ?? { id: m.id };
          const meta = spec.isGateway ? { ...m, ...selected } : { ...selected, ...m };
          merged.set(m.id, { ...meta, ...PC.resolveModelLimits(selected, m) });
        }
        return [...merged.values()].filter(P.isConversationModel).map(m => makeEntry(m, effModelUrl, cw));
      },
      api: spec.allStreams ? allApiStreams() : API_STREAM_FACTORIES[spec.api](),
    });
    // Pi restores stored runtime models before fetching. Reapply current limits
    // to a matching cache row instead of reviving an old route or a larger cap.
    this.models.setProvider(withGoSessions({ ...provider, refreshModels: async ctx => {
      const configured = configuredModels();
      const stored = ctx.stored && { ...ctx.stored, models: ctx.stored.models.flatMap(m => {
        if (!isModelType(m, "chat") || m.provider !== spec.id || m.baseUrl !== spec.modelBaseUrl || typeof m.id !== "string" || m.api !== apiFor(m.id)) return [];
        const selected = configured.get(m.id);
        if (!selected) return [m];
        if (!P.isConversationModel(selected)) return [];
        const limits = PC.resolveModelLimits(selected, { maxTokens: m.maxTokens });
        return [makeEntry({ ...selected, ...limits })];
      }) };
      await provider.refreshModels!({ ...ctx, stored });
    } }));
  }

  #syncSubscriptionModels(subs: Record<string, P.CustomModelConfig[]> | undefined) {
    for (const [pid, native] of this.#nativeBuiltins) {
      if (!native.auth.oauth) continue;
      const entries = (PC.subscriptionModelsFor(subs, pid) ?? []).filter(P.isConversationModel);
      const snap = JSON.stringify(entries);
      if ((this.#subSnapshots.get(pid) ?? "[]") === snap) continue;
      this.#subSnapshots.set(pid, snap);
      if (!entries.length) { this.models.setProvider(native); continue; }
      const getModels = (): readonly Model<Api>[] => {
        const cur = native.getModels();
        const tpls = [...cur, ...(this.#builtinTemplates.get(pid) ?? []).filter((m) => !cur.some((e) => e.id === m.id))];
        const byId = new Map(cur.map((m) => [m.id, m]));
        for (const e of entries) {
          const template = PC.subscriptionModelTemplate(pid, e.id, tpls) as Model<Api> & { maxInputTokens?: number };
          const { maxInputTokens: _templateInput, ...tpl } = template;
          const known = tpl.id === e.id;
          const limits = PC.resolveModelLimits(e, known ? template : undefined);
          const fallback = known ? tpl.contextWindow : Math.min(DEFAULT_CONTEXT_WINDOW, tpl.contextWindow);
          const thinkingLevelMap = PC.sanitizeThinkingLevelMapForApi(e.thinkingLevelMap, tpl.api) ?? tpl.thinkingLevelMap;
          const input = e.modalities ? e.modalities.filter((m): m is "text" | "image" => m === "text" || m === "image")
            : e.vision !== undefined ? (e.vision ? ["text" as const, "image" as const] : ["text" as const]) : [...tpl.input];
          byId.set(e.id, {
            ...tpl, ...limits, id: e.id, name: e.name?.trim() || (known ? tpl.name : e.id),
            input: input.length ? input : ["text"], reasoning: e.reasoning ?? tpl.reasoning,
            contextWindow: effectiveContextWindow(limits, fallback), maxTokens: limits.maxTokens ?? tpl.maxTokens,
            ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
            ...(!known ? { cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } : {}),
          });
        }
        return [...byId.values()];
      };
      this.models.setProvider({
        ...native, getModels,
        getAllModels: () => [...(native.getAllModels?.() ?? native.getModels()).filter((m) => !isModelType(m, "chat")), ...getModels()],
      });
    }
  }

  async #inspectProviderItem(p: Provider<Api>): Promise<P.ProviderCatalogItem> {
    const check = await this.models.checkAuth(p.id).catch(() => undefined);
    const stored = await this.credentials.read(p.id);
    const meta = this.#customMeta.get(p.id);
    const conn = this.#cfg ? PC.findProviderConnection(this.#cfg, p.id, undefined, { allowDisabledGateway: true }) : undefined;
    const customModels = meta?.models ?? conn?.models ?? PC.subscriptionModelsFor(this.#cfg?.subscriptionModels, p.id);
    const builtin = this.#nativeBuiltins.has(p.id);
    const configuredIds = PC.collectConfiguredModelIds(this.#cfg, this.#roles, p.id, customModels);
    const liveIds = this.#liveCatalogs.get(p.id)?.ids;
    // A static OAuth provider has no remote refresh. Expose its SDK catalog as
    // candidates only. The serializer applies the account filter to both lists.
    const subscription = builtin && check?.type === "oauth" && stored?.type === "oauth";
    const templates = subscription && !p.refreshModels ? this.#builtinTemplates.get(p.id) : undefined;
    const catalogIds = liveIds ?? (subscription
      ? new Set(templates?.filter(P.isConversationModel).map(m => m.id)) : configuredIds);
    const api = meta?.api ?? (p.id === GW_ID ? this.#cfg?.apiMode : undefined);
    const modelCatalogSource: P.ProviderCatalogItem["modelCatalogSource"] =
      api === "google-vertex" && P.isOfficialVertexBaseUrl(p.baseUrl ?? "") ? "official-documentation"
      : liveIds ? "remote" : templates || (builtin && !subscription && !configuredIds.size) ? "preset" : "configured";
    const vertex = meta ?? (p.id === GW_ID ? this.#cfg : undefined);
    return PC.serializeProviderCatalogItem(p, this.models, compact({
      builtin, preset: meta?.preset, isGateway: p.id === GW_ID ? true : undefined, api,
      vertexProject: api === "google-vertex" ? vertex?.vertexProject : undefined,
      vertexLocation: api === "google-vertex" ? vertex?.vertexLocation : undefined,
      customModels, authenticated: Boolean(check),
      authType: check?.type ?? (stored?.type === "oauth" ? "oauth" : stored ? "api_key" : undefined),
      authSource: check?.source, credential: stored,
      modelIds: catalogIds, configuredModelIds: configuredIds,
      supportsModelDiscovery: api ? supportsApiModelDiscovery(api) : Boolean(p.refreshModels),
      lookupMetadata: (id: string, hints?: { preset?: string; api?: P.CustomProviderApi }) => this.metadataRegistry.lookup(id, hints),
      modelCatalogSource,
    }));
  }

  #resolveTargetMeta(req: { providerId?: string; preset?: string; baseUrl?: string }) {
    const providerId = req.providerId?.trim() || undefined;
    const customMeta = providerId ? this.#customMeta.get(providerId) : undefined;
    const presetId = req.preset?.trim().toLowerCase() || customMeta?.preset?.trim().toLowerCase();
    const presetMeta = presetId ? PC.PRESET_BY_ID.get(presetId) : undefined;
    const existingBaseUrl = providerId === GW_ID ? this.#cfg?.baseUrl
      : customMeta?.baseUrl ?? (providerId ? this.models.getProvider(providerId)?.baseUrl : undefined);
    return { providerId, customMeta, presetId, presetMeta, existingBaseUrl };
  }

  #buildModelEnricher(presetMeta: PC.MainstreamProviderPreset | undefined, targetApi: P.CustomProviderApi, officialSource: boolean) {
    const presetById = new Map((presetMeta?.builtinId ? this.models.getModels(presetMeta.builtinId) : []).map((m) => [m.id.toLowerCase(), m]));
    const globalById = new Map<string, Model<Api>>();
    const isAgg = (id: string) => id === "openrouter" || id === "github-copilot" || id === "amazon-bedrock" || id === "vercel-ai-gateway";
    const sortedBuiltins = [...this.#nativeBuiltins.keys()].filter((id) => !oauthAccountBase(id)).sort((a, b) =>
      (isAgg(a) ? 1 : 0) - (isAgg(b) ? 1 : 0) || (FEATURED_RANK.get(a) ?? 999) - (FEATURED_RANK.get(b) ?? 999));
    for (const id of sortedBuiltins) {
      for (const m of this.models.getModels(id)) {
        const lo = m.id.toLowerCase();
        if (!globalById.has(lo)) globalById.set(lo, m);
        const s = lo.indexOf("/");
        if (s > 0 && !globalById.has(lo.slice(s + 1))) globalById.set(lo.slice(s + 1), m);
      }
    }
    const isExplicitMap = (map: P.ThinkingLevelMapConfig | undefined) =>
      Boolean(map && (["low", "medium", "high"] as const).every((k) => Object.hasOwn(map, k)));
    return (raw: RawDiscoveredModel): P.ProviderModelItem => {
      const cands = MP.normalizeModelIdCandidates(raw.id);
      const match = cands.map((c) => presetById.get(c)).find(Boolean) ?? cands.map((c) => globalById.get(c)).find(Boolean);
      const base = match ? PC.toProviderModelItem(match, undefined, presetMeta?.id) : undefined;
      const reg = this.metadataRegistry.lookup(raw.id, { preset: presetMeta?.id, api: targetApi });
      const outputModalities = raw.outputModalities?.length ? raw.outputModalities : reg?.outputModalities?.length ? reg.outputModalities : base?.outputModalities;
      const inferred = P.inferModelPurpose(compact({ id: raw.id, purpose: raw.purpose ?? reg?.purpose, outputModalities }));
      const purpose = raw.purpose ?? reg?.purpose ?? base?.purpose ?? (inferred !== "chat" ? inferred : undefined);
      const metadataSource: P.ModelMetadataSource = raw.contextWindow !== undefined || raw.maxInputTokens !== undefined || raw.maxTokens !== undefined || raw.inputModalities?.length
        ? "provider-api" : reg ? reg.source : base ? "pi-ai" : "default";
      if (purpose && purpose !== "chat") {
        return {
          ...PC.nonChatConfigToProviderModelItem(compact({
            id: raw.id, purpose, protocolAdapter: raw.protocolAdapter, voices: raw.voices?.length ? [...raw.voices] : undefined,
            name: raw.name || reg?.name || base?.name, outputModalities,
            contextWindow: raw.contextWindow ?? reg?.contextWindow, maxTokens: raw.maxTokens ?? reg?.maxTokens,
          }), targetApi, presetMeta?.id),
          metadataSource,
        };
      }
      const api: P.CustomProviderApi = presetMeta?.supportedApis && match?.api && (P.CUSTOM_PROVIDER_APIS as readonly string[]).includes(match.api)
        ? (match.api as P.CustomProviderApi) : targetApi;
      const contextWindow = raw.contextWindow ?? reg?.contextWindow ?? base?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
      const maxInputTokens = raw.maxInputTokens ?? raw.contextWindow ?? reg?.maxInputTokens ?? base?.maxInputTokens;
      const maxTokens = Math.min(raw.maxTokens ?? reg?.maxTokens ?? base?.maxTokens ?? DEFAULT_MAX_TOKENS, contextWindow);
      const modalities: P.ModelModality[] = raw.inputModalities?.length ? [...raw.inputModalities]
        : reg?.inputModalities?.length ? [...reg.inputModalities] : base?.modalities?.length ? [...base.modalities] : ["text"];
      const reasoning = raw.reasoning ?? reg?.reasoning ?? base?.reasoning ?? false;
      let thinkingLevelMap: P.ThinkingLevelMapConfig | undefined;
      let supportedThinkingLevels: P.ThinkingEffort[] = ["off"];
      let thinkingLevels: P.ProviderModelItem["thinkingLevels"];
      if (reasoning) {
        const useBaseThinking = Boolean(base && match?.api === api && (isExplicitMap(base.thinkingLevelMap) || !reg?.reasoningEfforts?.length));
        if (useBaseThinking && base) {
          thinkingLevelMap = PC.sanitizeThinkingLevelMapForApi(base.thinkingLevelMap, api);
          const allowed = PC.allowedThinkingWireValuesForApi(api);
          supportedThinkingLevels = allowed ? base.supportedThinkingLevels.filter((l) => allowed.includes(l)) : [...base.supportedThinkingLevels];
          if (!supportedThinkingLevels.length) supportedThinkingLevels = ["medium", "high"];
          thinkingLevels = supportedThinkingLevels.map((l) => {
            const rawWire = l === "off" ? "off" : thinkingLevelMap?.[l as P.BuiltinThinkingEffort];
            const value = typeof rawWire === "string" && rawWire.trim() ? rawWire.trim() : l;
            return { id: l, label: l, value };
          });
        } else if (reg) ({ thinkingLevelMap, supportedThinkingLevels, thinkingLevels } = MP.buildThinkingConfigFromRegistry(api, reg));
        else supportedThinkingLevels = PC.GOOGLE_APIS.has(api) ? ["off", "low", "medium", "high"] : ["off", "low", "medium", "high", "xhigh"];
      }
      return compact({
        id: raw.id, outputModalities: outputModalities ? [...outputModalities] : undefined,
        name: raw.name || reg?.name || base?.name || raw.id, api, reasoning, thinkingEnabled: reasoning,
        vision: modalities.includes("image"), modalities, contextWindow, maxInputTokens, maxTokens,
        supportedThinkingLevels, thinkingLevelMap, thinkingLevels,
        nativeTools: MP.resolveDefaultNativeTools({ modelId: raw.id, api, officialSource, presetId: presetMeta?.id, registryEntry: reg }),
        metadataSource,
      });
    };
  }

  async resolveModelMetadata(req: P.ResolveModelMetadataRequest): Promise<P.ResolveModelMetadataResponse> {
    const modelId = req.modelId.trim();
    if (!modelId) throw new Error("请填写模型 ID");
    const { providerId, customMeta, presetMeta } = this.#resolveTargetMeta(req);
    const baseUrl = req.baseUrl?.trim() || customMeta?.baseUrl || presetMeta?.baseUrl || "";
    const officialSource = Boolean((providerId && this.#nativeBuiltins.has(providerId)) || (presetMeta && (!baseUrl || (presetMeta.baseUrl && PC.isSameOrigin(baseUrl, presetMeta.baseUrl)))));
    if (req.refreshMetadata) await this.metadataRegistry.refresh();
    const model = this.#buildModelEnricher(presetMeta, req.api, officialSource)({ id: modelId });
    const api = (model.api && (P.CUSTOM_PROVIDER_APIS as readonly string[]).includes(model.api) ? model.api : req.api) as P.CustomProviderApi;
    const allowed = PC.allowedThinkingWireValuesForApi(api);
    const nativeSearchAllowed = MP.isOfficialNativeSearchDefaultEligible({ api, officialSource, presetId: presetMeta?.id })
      || Boolean(officialSource && presetMeta?.id === "openrouter" && ["openai-completions", "openai-responses", "anthropic-messages"].includes(api));
    return compact({ model, allowedThinkingWireValues: allowed ? [...allowed] : undefined, nativeSearchAllowed });
  }

  async discoverModels(req: P.DiscoverModelsRequest): Promise<P.DiscoverModelsResponse> {
    const t0 = Date.now();
    const { providerId, customMeta, presetId, presetMeta, existingBaseUrl } = this.#resolveTargetMeta(req);
    const rawBase = req.baseUrl?.trim() || existingBaseUrl || presetMeta?.baseUrl || "";
    if (!rawBase) return { ok: false, models: [], latencyMs: 0, error: "请填写 BaseURL" };
    const api = req.api;
    const baseUrl = normalizeProviderBaseUrl(rawBase, api);
    const publicVertex = api === "google-vertex" && P.isOfficialVertexBaseUrl(baseUrl);
    if (api === "google-vertex" && !publicVertex) {
      const savedV = providerId === GW_ID ? this.#cfg : customMeta;
      P.normalizeVertexConfig({ vertexProject: req.vertexProject ?? savedV?.vertexProject, vertexLocation: req.vertexLocation ?? savedV?.vertexLocation });
    }
    try { const u = new URL(baseUrl); if (u.protocol !== "http:" && u.protocol !== "https:") throw 0; }
    catch { return { ok: false, models: [], latencyMs: 0, error: "BaseURL 格式无效" }; }
    let key = publicVertex ? undefined : req.apiKey?.trim() || undefined;
    if (!publicVertex && !key && providerId && (!req.baseUrl?.trim() || (existingBaseUrl ? PC.isSameOrigin(baseUrl, existingBaseUrl) : false))) {
      const stored = await this.credentials.read(providerId);
      key = providerId === GW_ID ? this.#gatewayApiKey(stored, baseUrl)?.key
        : customMeta ? apiKeyForOrigin(stored, baseUrl) : stored?.type === "api_key" ? stored.key : undefined;
    }
    const officialSource = Boolean(presetMeta?.baseUrl && PC.isSameOrigin(baseUrl, presetMeta.baseUrl));
    try {
      const [rawItems] = await Promise.all([
        fetchLiveProviderModels({ baseUrl, api, apiKey: key, ...(presetId ? { preset: presetId } : {}), signal: AbortSignal.timeout(30_000) }),
        req.refreshMetadata ? this.metadataRegistry.refresh().catch(() => undefined) : Promise.resolve(undefined),
      ]);
      return {
        ok: true, models: rawItems.map(this.#buildModelEnricher(presetMeta, api, officialSource)),
        latencyMs: Math.max(0, Date.now() - t0),
        ...(publicVertex ? { source: "official-documentation" as const, sourceUrl: VERTEX_PUBLIC_CATALOG_URL } : {}),
      };
    } catch (err) {
      return { ok: false, models: [], latencyMs: Math.max(0, Date.now() - t0), error: err instanceof Error ? err.message : String(err) };
    }
  }

  async listCatalog(): Promise<P.ProviderCatalogItem[]> {
    // Keep boot offline. The first catalog readers share one request per
    // restored login, even if multiple settings views mount together.
    if (this.#restoredSubscriptions.size && !this.#initialRefresh) {
      const ids = [...this.#restoredSubscriptions];
      this.#initialRefresh = Promise.all(ids.map(id => this.#forceRefresh(id)))
        .then(() => undefined).finally(() => { this.#initialRefresh = undefined; });
    }
    await this.#initialRefresh;
    await this.#accountIdentity.backfillMissing(this.credentials, (id) => oauthAccountBase(id) ?? id);
    const items = await Promise.all([...this.models.getProviders()].map((p) => this.#inspectProviderItem(p)));
    return items.sort((a, b) =>
      (a.id === GW_ID ? -1 : b.id === GW_ID ? 1 : a.builtin !== b.builtin ? (a.builtin ? 1 : -1)
        : a.authenticated !== b.authenticated ? (a.authenticated ? -1 : 1)
        : (FEATURED_RANK.get(a.id) ?? 999) - (FEATURED_RANK.get(b.id) ?? 999) || a.name.localeCompare(b.name)));
  }

  #requireProvider(id: string) { const p = this.models.getProvider(id); if (!p) throw new Error(`Provider '${id}' not found`); return p; }
  getProviderCatalogItem(id: string) { return this.#inspectProviderItem(this.#requireProvider(id)); }

  async setApiKey(id: string, apiKey: string): Promise<P.ProviderCatalogItem> {
    const provider = this.#requireProvider(id);
    if (!provider.auth.apiKey) throw new Error(`Provider '${id}' does not support API key authentication`);
    const cleanKey = apiKey.trim();
    if (!cleanKey) throw new Error("API Key 不能为空");
    await this.beforeAccountChange?.(id);
    const origin = id === GW_ID || this.#customMeta.has(id) ? PC.getOriginSafe(provider.baseUrl ?? "") : null;
    await this.credentials.modify(id, async (cur) => {
      const env = { ...(cur?.type === "api_key" ? cur.env : undefined), ...(origin ? { [API_KEY_ORIGIN_ENV]: origin } : {}) };
      return { type: "api_key", key: cleanKey, ...(Object.keys(env).length ? { env } : {}) };
    });
    this.#liveCatalogs.delete(id);
    await this.#forceRefresh(id).catch(() => undefined);
    return this.#inspectProviderItem(provider);
  }

  isOfficialNativeSearchAllowed(id: string): boolean {
    if (id === "google" || id === "google-vertex") return false;
    if (this.#nativeBuiltins.has(id)) return true;
    const meta = this.#customMeta.get(id);
    if (!meta?.preset || meta.preset === "google" || meta.preset === "google-vertex") return false;
    const preset = PC.PRESET_BY_ID.get(meta.preset);
    return Boolean(preset?.baseUrl && PC.isSameOrigin(meta.baseUrl, preset.baseUrl));
  }

  async resolveConfiguredModel(providerId: string, modelId: string) {
    const cleanId = modelId.trim();
    if (!cleanId) return undefined;
    const meta = this.#customMeta.get(providerId);
    const conn = this.#cfg ? PC.findProviderConnection(this.#cfg, providerId) : undefined;
    const src = meta ?? (conn && conn.kind !== "subscription" ? conn : undefined);
    const configured = src?.models.find((m) => m.id === cleanId);
    if (!src?.baseUrl || !src.api || !configured) return undefined;
    const model = cloneJson(configured);
    const protocolAdapter = model.protocolAdapter ?? P.defaultProtocolAdapterForModel(P.inferModelPurpose(model), cleanId, src.api, src.preset);
    const apiKey = await this.resolveServiceApiKey(providerId, cleanId, src.baseUrl)
      ?? (src.authMode === "none" && supportsKeylessLocalModel(src.baseUrl, src.api) ? LOCAL_KEYLESS_SYNTHETIC_API_KEY : undefined);
    const defVoices = P.defaultVoicesForAdapter(protocolAdapter, cleanId);
    const voices = P.inferModelPurpose(model) === "live" && P.isAdaptedLiveModel(protocolAdapter, cleanId)
      ? [...new Set([...defVoices, ...(model.voices ?? [])])]
      : model.voices?.length ? [...model.voices] : defVoices;
    return compact({
      providerId, modelId: cleanId, baseUrl: src.baseUrl, api: src.api,
      preset: src.preset, authMode: src.authMode, vertexProject: src.vertexProject, vertexLocation: src.vertexLocation,
      model, protocolAdapter, voices,
      apiKey,
    });
  }

  resolveServiceApiKey(id: string, modelId: string, baseUrl: string) {
    return modelId.trim() ? this.resolveProbeApiKey(id, baseUrl) : Promise.resolve(undefined);
  }

  async resolveProbeApiKey(id: string, baseUrl: string): Promise<string | undefined> {
    const p = this.models.getProvider(id);
    if (!p?.auth.apiKey || !p.baseUrl || !PC.isSameOrigin(p.baseUrl, baseUrl)) return undefined;
    const cred = await this.credentials.read(id);
    if (id === GW_ID) return this.#gatewayApiKey(cred, baseUrl)?.key;
    if (cred?.type !== "api_key") return undefined;
    return this.#customMeta.has(id) ? apiKeyForOrigin(cred, baseUrl) : cred.key;
  }

  async logout(id: string) {
    const p = this.models.getProvider(id);
    if (p) await this.beforeAccountChange?.(id);
    for (const s of this.#oauthSessions.values()) if (s.providerId === id && s.status === "pending") this.#cancelLogin(s, true);
    await this.models.logout(id);
    this.#liveCatalogs.delete(id); this.#accountIdentity.reset(id);
    this.#restoredSubscriptions.delete(id);
    if (oauthAccountBase(id)) {
      this.#forgetAccount(id);
      await this.modelsStore.delete(id);
      return null;
    }
    if (p?.auth.oauth) {
      this.models.setProvider(p); // Supersede an in-flight catalog request on logout.
      const original = builtinProviders().find((b) => b.id === id);
      if (original && original.name !== p.name) this.#setAccountName(id, original.name);
    }
    return p ? this.getProviderCatalogItem(id) : null;
  }

  async #accountName(id: string, requested?: string) {
    const base = oauthAccountBase(id) ?? id;
    const hasLegacy = (await this.credentials.read(base))?.type === "oauth";
    const used = new Set([...this.#nativeBuiltins.values()]
      .filter((p) => p.id !== id && (oauthAccountBase(p.id) === base || (p.id === base && hasLegacy)))
      .map((p) => p.name.trim().toLowerCase()));
    const original = this.#nativeBuiltins.get(base)!.name;
    let name = requested?.trim() ?? original;
    if (requested === undefined) for (let n = 2; used.has(name.toLowerCase()); n++) name = `${original} ${n}`;
    if (!name || name.length > 80 || /[\x00-\x1f\x7f]/.test(name)) PC.settingsErr("连接名称无效。");
    if (used.has(name.toLowerCase())) PC.settingsErr("订阅连接名称重复。", 409);
    return name;
  }

  async renameSubscription(id: string, requested: string) {
    if (!this.#nativeBuiltins.get(id)?.auth.oauth) PC.settingsErr("订阅连接不存在。");
    const name = await this.#accountName(id, requested);
    await this.credentials.modify(id, async (current) => {
      if (current?.type !== "oauth") PC.settingsErr("订阅连接不存在。");
      return { ...current, kuloConnectionName: name };
    });
    this.#setAccountName(id, name);
    return this.getProviderCatalogItem(id);
  }

  async refreshProvider(id: string): Promise<P.ProviderCatalogItem> {
    const provider = this.#requireProvider(id);
    const api = this.#customMeta.get(id)?.api ?? (id === GW_ID ? this.#cfg?.apiMode : undefined);
    if (api === "google-vertex" && P.isOfficialVertexBaseUrl(provider.baseUrl ?? "")) {
      const cat = await this.discoverModels({ providerId: id, api });
      if (!cat.ok) throw new Error(cat.error || "获取官方模型目录失败，请重试。");
      return { ...(await this.#inspectProviderItem(provider)), models: cat.models };
    }
    if (!provider.refreshModels) throw new Error("此供应商暂不支持实时获取模型列表，请手动添加模型。");
    const rev = this.#refreshRevs.get(id) ?? 0;
    this.#liveCatalogs.delete(id);
    const res = await this.#forceRefresh(id);
    if (res.errors.get(id)) throw res.errors.get(id);
    if (res.aborted) throw new Error("获取模型列表超时，请重试。");
    if ((this.#refreshRevs.get(id) ?? 0) === rev) throw new Error("未能获取实时模型列表，请检查 API Key 或授权状态。");
    if (provider.auth.oauth) await this.#accountIdentity.refreshIfMissing(id, oauthAccountBase(id) ?? id, this.credentials);
    return this.#inspectProviderItem(provider);
  }

  async startOAuthLogin(providerId: string, agentName = "Kulo", options: P.ProviderOAuthOptions = {}): Promise<P.OAuthSessionView> {
    if (!this.#nativeBuiltins.get(providerId)?.auth.oauth) PC.settingsErr("该服务商不支持订阅登录。");
    if (options.create) {
      if (oauthAccountBase(providerId)) PC.settingsErr("请使用原始服务商添加订阅。");
      providerId = newOAuthAccountId(providerId);
      const name = await this.#accountName(providerId, options.name);
      this.#registerBuiltin(oauthAccountProvider(providerId, name));
    } else if ([...this.#oauthSessions.values()].some((s) => s.providerId === providerId && s.status === "pending")) {
      PC.settingsErr("此连接正在登录。", 409);
    }
    if (!options.create) await this.beforeAccountChange?.(providerId);
    const cutoff = Date.now() - 10 * 60_000;
    for (const [id, s] of this.#oauthSessions) if (s.status !== "pending" && s.createdAt < cutoff) this.#oauthSessions.delete(id);
    const sessionId = crypto.randomUUID();
    const ac = new AbortController();
    const s: InternalOAuthSession = { sessionId, providerId, status: "pending", infoMessages: [], abortController: ac, createdAt: Date.now() };
    this.#oauthSessions.set(sessionId, s);
    const first = makeSignal();
    const pulse = () => { first.trigger(); s.notifyUpdate?.(); };
    const interaction: AuthInteraction = {
      signal: ac.signal,
      notify: (ev) => {
        if (ev.type === "auth_url") s.authUrl = ev.url;
        else if (ev.type === "device_code") {
          s.deviceCode = compact({ userCode: ev.userCode, verificationUri: ev.verificationUri, expiresInSeconds: ev.expiresInSeconds });
          s.authUrl ||= ev.verificationUri;
        } else if (ev.type === "info") s.infoMessages = [...s.infoMessages, PC.localizeOAuthInfo(ev.message)].slice(-20);
        else if (ev.type === "progress") s.progressMessage = PC.localizeOAuthProgress(ev.message);
        pulse();
      },
      prompt: (prompt) => new Promise<string>((resolve, reject) => {
        s.prompt = PC.localizeOAuthPrompt(prompt, crypto.randomUUID());
        const cleanup = () => {
          s.prompt = s.resolvePrompt = s.rejectPrompt = undefined;
          prompt.signal?.removeEventListener("abort", onP);
          ac.signal.removeEventListener("abort", onS);
        };
        const onP = () => { cleanup(); reject(prompt.signal?.reason instanceof Error ? prompt.signal.reason : new Error("Prompt cancelled")); };
        const onS = () => { cleanup(); reject(new Error("OAuth login cancelled")); };
        if (prompt.signal?.aborted) return onP();
        if (ac.signal.aborted) return onS();
        s.resolvePrompt = (v) => { cleanup(); resolve(v); };
        s.rejectPrompt = (e) => { cleanup(); reject(e); };
        prompt.signal?.addEventListener("abort", onP, { once: true });
        ac.signal.addEventListener("abort", onS, { once: true });
        pulse();
      }),
    };
    void this.models.login(providerId, "oauth", interaction, { agentName, getDeviceId: () => getOrCreateDeviceId(this.stateDir) })
      .then(async () => {
        if (s.status !== "pending") return;
        s.prompt = undefined; s.authUrl = undefined; s.deviceCode = undefined;
        this.#liveCatalogs.delete(providerId);
        // Clients select the first usable model once, when they see "completed".
        // Login has committed, so a catalog failure must not remove the account.
        const vendor = oauthAccountBase(providerId) ?? providerId;
        if (this.#nativeBuiltins.get(providerId)?.refreshModels) {
          const catalog = new AbortController();
          s.catalog = catalog;
          s.progressMessage = PC.localizeOAuthProgress("Enabling models");
          const [result] = await Promise.all([
            this.#forceRefresh(providerId, catalog.signal).catch(() => undefined),
            this.#accountIdentity.syncAfterLogin(providerId, vendor, this.credentials, AbortSignal.any([ac.signal, catalog.signal])),
          ]);
          if (!catalog.signal.aborted && (!result || result.aborted || result.errors.has(providerId))) {
            s.infoMessages.push("已登录，模型目录暂时不可用，请稍后刷新。");
          }
          s.catalog = undefined;
        } else {
          await this.#accountIdentity.syncAfterLogin(providerId, vendor, this.credentials, ac.signal);
        }
        s.progressMessage = undefined;
        if (s.status === "pending") s.status = "completed";
        pulse();
      })
      .catch((err) => {
        if (options.create) this.#forgetAccount(providerId);
        s.prompt = undefined;
        s.status = ac.signal.aborted ? "cancelled" : "failed";
        s.error = ac.signal.aborted ? "已取消登录" : PC.localizeOAuthError(err instanceof Error ? err.message : String(err));
        pulse();
      });
    await Promise.race([first.promise, sleep(180)]);
    return this.#toSessionView(s);
  }

  getOAuthSession(id: string) { const s = this.#oauthSessions.get(id); return s ? this.#toSessionView(s) : null; }

  async respondOAuthPrompt(sessionId: string, promptId: string | undefined, value: string): Promise<P.OAuthSessionView> {
    const s = this.#oauthSessions.get(sessionId);
    if (!s) throw new Error(`OAuth session '${sessionId}' not found`);
    if (!s.prompt || !s.resolvePrompt || (promptId && s.prompt.id !== promptId)) return this.#toSessionView(s);
    const next = makeSignal();
    s.notifyUpdate = next.trigger;
    try {
      s.resolvePrompt(value);
      await Promise.race([next.promise, sleep(250)]);
      await sleep(25);
    } finally { s.notifyUpdate = undefined; }
    return this.#toSessionView(s);
  }

  cancelOAuthSession(sessionId: string): P.OAuthSessionView | null {
    const s = this.#oauthSessions.get(sessionId);
    if (!s) return null;
    if (s.status === "pending") this.#cancelLogin(s, false);
    return this.#toSessionView(s);
  }

  #cancelLogin(s: InternalOAuthSession, logout: boolean) {
    if (s.catalog) {
      // Closing the progress dialog after sign-in stops discovery only.
      s.catalog.abort();
      s.progressMessage = undefined;
      if (!logout) { s.status = "completed"; return; }
    } else {
      s.abortController.abort(new Error("OAuth login cancelled"));
      s.rejectPrompt?.(new Error("OAuth login cancelled"));
    }
    s.status = "cancelled";
    s.error = "已取消登录";
  }

  #toSessionView(s: InternalOAuthSession): P.OAuthSessionView {
    return compact({
      sessionId: s.sessionId, providerId: s.providerId, status: s.status, authUrl: s.authUrl, instructions: s.instructions,
      deviceCode: s.deviceCode ? { ...s.deviceCode } : undefined, infoMessages: [...s.infoMessages],
      progressMessage: s.progressMessage, prompt: s.prompt ? cloneJson(s.prompt) : undefined, error: s.error,
    });
  }
}
