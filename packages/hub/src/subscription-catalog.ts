import { isModelType, type Api, type Model, type Provider, type ThinkingLevelMap } from "@earendil-works/pi-ai";
import { isConversationModel } from "@kulo/protocol";
import { DEFAULT_CONTEXT_WINDOW, effectiveContextWindow } from "./config.js";
import { readBoundedResponseText } from "./core/http-client.js";
import { asRecord, readNonEmptyString } from "./core/validation.js";
import { fetchModelListPage, parseModelListPage, type RawDiscoveredModel } from "./provider-discovery.js";
import { oauthAccountBase } from "./subscription-accounts.js";

// The two OpenAI login methods issue tokens for different resources. Never
// derive an OAuth request destination from user configuration or a response.
const catalogs = new Map([
  ["openai", "https://api.openai.com/v1/models"],
  ["openai-codex", "https://chatgpt.com/backend-api/codex/models?client_version=0.179.0"],
  ["openrouter", "https://openrouter.ai/api/v1/models/user"],
  ["kimi-coding", "https://api.kimi.com/coding/v1/models"],
  ["meta", "https://api.meta.ai/v1/models"],
  ["xai", "https://api.x.ai/v1/models"],
]);

type Candidate = RawDiscoveredModel & { thinkingLevelMap?: ThinkingLevelMap };
const invalid = () => new Error("上游返回的订阅模型目录格式无效。");
const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

function reasoningLevels(raw: unknown): ThinkingLevelMap | undefined {
  if (!Array.isArray(raw)) return;
  const supported = new Set(raw.map(entry => asRecord(entry)?.effort ?? entry));
  if (!levels.some(level => supported.has(level))) return;
  const map: ThinkingLevelMap = {};
  for (const level of levels) map[level] = supported.has(level) ? level : null;
  if (supported.has("none")) map.off = "none";
  return map;
}

function parseCandidates(vendor: string, data: unknown): Candidate[] {
  const body = asRecord(data);
  if (!body || body.error) throw invalid();
  if (vendor === "openai" || vendor === "openai-codex") {
    // Sign in with ChatGPT and Codex both return ordered models[].slug,
    // unlike the API-key endpoint's data[].id.
    if (!Array.isArray(body.models)) throw invalid();
    return body.models.flatMap((value): Candidate[] => {
      const row = asRecord(value);
      if (!row || typeof row.visibility !== "string") throw invalid();
      if (row.visibility !== "list") return [];
      const id = readNonEmptyString(row.slug);
      if (!id) throw invalid();
      const [model] = parseModelListPage({ data: [{ ...row, id }] }, "openai-responses").models;
      if (!model) throw invalid();
      const thinkingLevelMap = reasoningLevels(row.supported_reasoning_levels);
      return [{ ...model, ...(thinkingLevelMap && { thinkingLevelMap, reasoning: true }) }];
    });
  }
  if (!Array.isArray(body.data)) throw invalid();
  return parseModelListPage(body, "openai-completions").models;
}

function materialize(provider: Provider<Api>, vendor: string, rows: Candidate[]): Model<Api>[] {
  const known = provider.getModels();
  const templates = new Map(known.map(m => [m.id, m]));
  const fallback = vendor === "openrouter" ? known.find(m => m.api === "openai-completions") : known[0];
  const result = new Map<string, Model<Api>>();
  for (const row of rows) {
    if (!isConversationModel(row) || result.has(row.id)) continue;
    if (row.id.length > 256 || /[\x00-\x1f\x7f]/.test(row.id)) throw invalid();
    const exact = templates.get(row.id);
    const base = exact ?? fallback;
    if (!base) continue;
    const { maxInputTokens: knownInput, ...template } = base as Model<Api> & { maxInputTokens?: number };
    const input = row.inputModalities?.filter(v => v === "text" || v === "image");
    const fallbackWindow = exact?.contextWindow ?? Math.min(template.contextWindow, DEFAULT_CONTEXT_WINDOW);
    const maxInputTokens = row.maxInputTokens ?? (exact ? knownInput : undefined);
    result.set(row.id, {
      ...template, id: row.id, provider: provider.id, name: row.name || exact?.name || row.id,
      input: input?.length ? input : template.input,
      reasoning: row.reasoning ?? template.reasoning,
      contextWindow: effectiveContextWindow({ contextWindow: row.contextWindow, maxInputTokens }, fallbackWindow),
      maxTokens: row.maxTokens ?? template.maxTokens,
      ...(maxInputTokens !== undefined && { maxInputTokens }),
      ...(row.thinkingLevelMap && { thinkingLevelMap: row.thinkingLevelMap }),
      ...(!exact && { cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }),
    });
  }
  return [...result.values()];
}

// Let pi-ai resolve and rotate credentials under its own lock. Only a
// generation-checked publication can replace this connection's live catalog.
export function withSubscriptionCatalog(
  provider: Provider<Api>, read: () => readonly Model<Api>[] | undefined, publish: (models: Model<Api>[]) => void,
): Provider<Api> {
  const vendor = oauthAccountBase(provider.id) ?? provider.id;
  const endpoint = catalogs.get(vendor);
  const oauth = provider.auth.oauth;
  if (!oauth || !endpoint || provider.refreshModels) return provider;
  return {
    ...provider,
    getModels: () => read() ?? provider.getModels(),
    getAllModels: () => {
      const current = read();
      const all = provider.getAllModels?.() ?? provider.getModels();
      return current ? [...all.filter(m => !isModelType(m, "chat")), ...current] : all;
    },
    async refreshModels(ctx) {
      if (!ctx.allowNetwork || ctx.credential?.type !== "oauth") return;
      const credential = ctx.credential;
      const auth = await oauth.toAuth(credential);
      const bearer = auth.apiKey ? `Bearer ${auth.apiKey}`
        : Object.entries(auth.headers ?? {}).find(([key]) => key.toLowerCase() === "authorization")?.[1];
      if (!bearer || !/^Bearer \S+$/i.test(bearer)) throw new Error("订阅授权不可用，请重新授权。");
      const headers: Record<string, string> = { Authorization: bearer, Accept: "application/json" };
      if (vendor === "openai-codex") {
        if (typeof credential.accountId !== "string" || !credential.accountId.trim()) throw new Error("订阅缺少账号信息，请重新授权。");
        headers["ChatGPT-Account-Id"] = credential.accountId;
        headers.originator = "pi";
      }
      const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(12_000)]);
      const response = await fetchModelListPage(new URL(endpoint), headers, signal).catch(() => {
        throw new Error(signal.aborted ? "获取订阅模型超时或已取消。" : "无法连接订阅模型目录，请检查网络连接。");
      });
      if (!response.ok) {
        await response.body?.cancel();
        const message = [401, 403].includes(response.status) ? "请检查订阅权限或重新授权" : "请稍后重试";
        throw new Error(`获取订阅模型失败 (HTTP ${response.status})，${message}。`);
      }
      let models: Model<Api>[];
      try {
        const json: unknown = JSON.parse(await readBoundedResponseText(response, 16 * 1024 * 1024));
        models = materialize(provider, vendor, parseCandidates(vendor, json));
      } catch {
        throw invalid();
      }
      await ctx.publish({ update: () => publish(models) });
    },
  };
}
