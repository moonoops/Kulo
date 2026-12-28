import { clampThinkingLevel, createModels, createProvider, type Api, type Model, type Models } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import * as P from "@kulo/protocol";
import { DEFAULT_CONTEXT_WINDOW, normalizeProviderBaseUrl, type KuloModelConfig, type OpenAIApiMode } from "./config.js";
import { compact } from "./core/validation.js";
import { modelFetch } from "./http-transport.js";
import { goSessionHeaders, withGoSessions } from "./opencode-go.js";
import * as PC from "./provider-connections.js";

export { KULO_GATEWAY_PROVIDER_ID, KULO_PROVIDER_ID, openAIResponsesCompat, sanitizeThinkingLevelMapForApi } from "./provider-connections.js";
export type MutableModels = ReturnType<typeof createModels>;

export function clampModelThinkingLevel(model: Model<Api> | undefined, requested: P.ThinkingEffort): P.BuiltinThinkingEffort {
  const builtin = PC.THINKING_MAP_KEYS.includes(requested as P.BuiltinThinkingEffort)
    ? (requested as P.BuiltinThinkingEffort) : "off";
  return model ? clampThinkingLevel(model, builtin) : builtin;
}

const THINKING_PREFIX = "kulo-thinking:";
const thinkingModelRef = (modelId: string, wire: string) =>
  THINKING_PREFIX + Buffer.from(JSON.stringify([modelId, wire])).toString("base64url");

// Durable looks up compaction overrides by the agent's stored model reference.
// The public catalog only lists physical models, while a custom thinking choice
// stores an alias that resolves to that same model at generation time.
export function* modelsForCompaction(models: Models, config: P.ModelGatewayConfig) {
  const connections = PC.listConfiguredProviderConnections(config);
  const configured = new Map(connections.map(c => [c.providerId, new Map(c.models.map(m => [m.id, m]))]));
  for (const model of models.getModels()) {
    yield model;
    if (!model.reasoning) continue;
    const entry = configured.get(model.provider)?.get(model.id);
    const wires = entry?.thinkingEnabled === false ? ["off"] : entry?.thinkingLevels?.map(level => level.value);
    if (wires?.length) for (const wire of new Set(wires)) yield { ...model, id: thinkingModelRef(model.id, wire) };
  }
}

export function withThinkingLevelModels(models: Models): Models {
  return new Proxy(models, {
    get(target, prop) {
      if (prop === "getModel") {
        return (provider: string, id: string): Model<Api> | undefined => {
          if (!P.isConversationModel({ id })) return undefined;
          const existing = target.getModel(provider, id);
          if (existing || !id.startsWith(THINKING_PREFIX)) return existing;
          let snap: unknown;
          try {
            snap = JSON.parse(Buffer.from(id.slice(THINKING_PREFIX.length), "base64url").toString("utf8"));
          } catch { return undefined; }
          if (!Array.isArray(snap) || snap.length !== 2 || typeof snap[0] !== "string"
            || typeof snap[1] !== "string" || !snap[1] || snap[1].length > 64) return undefined;
          const [modelId, wire] = snap as [string, string];
          const model = P.isConversationModel({ id: modelId }) ? target.getModel(provider, modelId) : undefined;
          if (!model) return undefined;
          const map = { ...model.thinkingLevelMap };
          if (wire === "off") {
            if (map.off === null) throw new Error(`模型「${modelId}」不支持关闭思考。`);
            const useNone = model.api.startsWith("openai-") || model.api === "azure-openai-responses"
              || model.api === "mistral-conversations";
            map.off = useNone ? "none" : "off";
          } else {
            const slot = PC.THINKING_MAP_KEYS.includes(wire as P.BuiltinThinkingEffort)
              ? (wire as P.BuiltinThinkingEffort) : "medium";
            map[slot] = wire;
          }
          return { ...model, thinkingLevelMap: map };
        };
      }
      const member = Reflect.get(target, prop, target);
      return typeof member === "function" ? member.bind(target) : member;
    },
  });
}

export function resolveModelThinkingSelection(
  models: Models, provider: string, modelId: string, requested: P.ThinkingEffort,
  config: Pick<KuloModelConfig, "gatewayModels" | "customProviders" | "subscriptionModels">,
): { model: { provider: string; modelId: string }; thinkingLevel: P.BuiltinThinkingEffort } {
  const model = models.getModel(provider, modelId);
  const custom = PC.findConfiguredModel({ ...config, defaultProvider: provider, gatewayDisabled: false }, provider, modelId);
  const purpose = P.inferModelPurpose(custom ?? { id: modelId });
  if (purpose !== "chat") {
    throw new Error(purpose === "image"
      ? `模型「${modelId}」是图像生成模型，请在工具技能的图像能力中使用。`
      : purpose === "embedding" || purpose === "rerank"
        ? `模型「${modelId}」是向量或重排模型，请在记忆设置中配置，不能作为对话模型使用。`
        : `模型「${modelId}」是语音或实时音频模型，不能作为对话模型使用。`);
  }
  if (model?.reasoning && custom?.thinkingEnabled === false) {
    return { model: { provider, modelId: thinkingModelRef(modelId, "off") }, thinkingLevel: "off" };
  }
  if (model?.reasoning && custom?.thinkingLevels?.length) {
    const opt = custom.thinkingLevels.find((i) => i.id === requested)
      ?? custom.thinkingLevels.find((i) => i.value === "off") ?? custom.thinkingLevels[0]!;
    const level = PC.THINKING_MAP_KEYS.includes(opt.value as P.BuiltinThinkingEffort)
      ? (opt.value as P.BuiltinThinkingEffort) : "medium";
    return { model: { provider, modelId: thinkingModelRef(modelId, opt.value) }, thinkingLevel: level };
  }
  return { model: { provider, modelId }, thinkingLevel: clampModelThinkingLevel(model, requested) };
}

export const createOpenAIModelEntry = (
  modelId: string, baseUrl: string, apiMode: OpenAIApiMode, providerId = PC.KULO_PROVIDER_ID,
  contextWindow = DEFAULT_CONTEXT_WINDOW, customModel?: P.CustomModelConfig,
): Model<"openai-completions"> | Model<"openai-responses"> =>
  PC.createCustomModelEntry(providerId, baseUrl, apiMode, { ...customModel, id: modelId }, contextWindow) as
    | Model<"openai-completions"> | Model<"openai-responses">;

export function syncOpenAICompatibleModels(
  models: MutableModels, getConfig: () => KuloModelConfig, getRoles: () => Record<string, P.RolePreset>,
): void {
  const cfg = getConfig();
  const ids = new Set([cfg.defaultModel, "gemini-4-hydrogen-xhigh", "gpt-4o", "gpt-4o-mini", "deepseek-chat", "deepseek-reasoner"]);
  for (const r of Object.values(getRoles())) {
    if (r.external) continue;
    if (r.modelId?.trim()) ids.add(r.modelId.trim());
    if (r.escalationModel?.provider?.trim() === PC.KULO_PROVIDER_ID && r.escalationModel.modelId?.trim()) {
      ids.add(r.escalationModel.modelId.trim());
    }
  }
  const apiMode: OpenAIApiMode = cfg.apiMode === "openai-responses" ? "openai-responses" : "openai-completions";
  models.setProvider(withGoSessions(createProvider({
    id: PC.KULO_PROVIDER_ID, name: "Kulo OpenAI-Compatible Provider", baseUrl: cfg.baseUrl,
    auth: {
      apiKey: {
        name: "KULO_API_KEY",
        resolve: async () => {
          const k = getConfig().apiKey ?? process.env.KULO_API_KEY?.trim() ?? process.env.OPENAI_API_KEY?.trim();
          return { auth: k ? { apiKey: k } : {} };
        },
      },
    },
    models: [...ids]
      .filter((id) => P.isConversationModel({ id }))
      .map((id) => createOpenAIModelEntry(id, cfg.baseUrl, apiMode, PC.KULO_PROVIDER_ID, cfg.contextWindow ?? DEFAULT_CONTEXT_WINDOW)),
    api: { "openai-completions": openAICompletionsApi(), "openai-responses": openAIResponsesApi() },
  })));
}

const probeSignal = (ms: number, ext?: AbortSignal) =>
  ext && typeof AbortSignal.any === "function" ? AbortSignal.any([ext, AbortSignal.timeout(ms)]) : (ext ?? AbortSignal.timeout(ms));

function probeSpec(api: P.CustomProviderApi, baseUrl: string, modelBaseUrl: string, model: string) {
  const chatBody = { model, messages: [{ role: "user", content: "ping" }], max_tokens: 4, stream: false };
  if (api === "anthropic-messages") {
    return { endpoint: `${baseUrl.replace(/\/v1$/, "")}/v1/messages`, body: { model, max_tokens: 16, messages: [{ role: "user", content: "ping" }] } };
  }
  if (api === "pi-messages") {
    return { endpoint: `${baseUrl}/messages`, body: { model, max_tokens: 16, messages: [{ role: "user", content: "ping" }] } };
  }
  if (api === "mistral-conversations") {
    return { endpoint: `${baseUrl.replace(/\/v1$/, "")}/v1/chat/completions`, body: chatBody };
  }
  if (PC.GOOGLE_APIS.has(api)) {
    const ver = new URL(modelBaseUrl).pathname.split("/").some((p) => /^v\d+(?:beta\d*)?$/.test(p));
    const endpoint = api === "google-vertex"
      ? `${ver ? modelBaseUrl : `${modelBaseUrl}/v1`}/publishers/google/models/${encodeURIComponent(model.replace(/^publishers\/google\/models\//, ""))}:generateContent`
      : `${baseUrl}/models/${encodeURIComponent(model)}:generateContent`;
    return { endpoint, body: { contents: [{ role: "user", parts: [{ text: "ping" }] }], generationConfig: { maxOutputTokens: 16 } } };
  }
  if (api === "openai-responses" || api === "openai-codex-responses" || api === "azure-openai-responses") {
    return { endpoint: `${baseUrl}/responses`, body: { model, input: "ping", max_output_tokens: 16, stream: false } };
  }
  return { endpoint: `${baseUrl}/chat/completions`, body: chatBody };
}

export async function probeOpenAICompatibleGateway(
  saved: KuloModelConfig, draft: P.ModelProbeRequest = {}, signal?: AbortSignal,
  savedCustom?: { baseUrl?: string; apiKey?: string; api?: P.CustomProviderApi; model?: string; vertexProject?: string; vertexLocation?: string },
): Promise<P.ModelProbeResult> {
  const checkedAt = Date.now();
  const targetApi: P.CustomProviderApi = draft.api ?? draft.apiMode ?? savedCustom?.api ?? saved.apiMode;
  const rawBase = draft.baseUrl?.trim() || savedCustom?.baseUrl || saved.baseUrl;
  const baseUrl = normalizeProviderBaseUrl(rawBase, targetApi);
  const model = draft.model?.trim() || savedCustom?.model?.trim() || (savedCustom ? "" : saved.defaultModel);
  const failProbe = (title: string, error: string, url = baseUrl): P.ModelProbeResult =>
    ({ ok: false, latencyMs: 0, baseUrl: url, model, availableModels: [], title, error, checkedAt });
  let parsedUrl: URL;
  try { parsedUrl = new URL(baseUrl); } catch { return failProbe("网关地址格式无效", "请输入以 http:// 或 https:// 开头的有效网关地址。", rawBase); }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    return failProbe("网关地址格式无效", "仅支持 http:// 或 https:// 协议的模型网关地址。");
  }
  if (!model) return failProbe("请选择要检测的模型", "请先填写或选择模型 ID。");
  if (!P.isConversationModel({ id: model })) {
    return failProbe("请选择对话模型", P.isImageGenerationModel({ id: model }) ? "请在工具技能的图像页测试生图模型。" : "请在语音设置页测试语音或实时通话模型。");
  }
  const savedV = savedCustom ?? saved;
  const vertex = targetApi === "google-vertex"
    ? P.normalizeVertexConfig({
        vertexProject: draft.vertexProject !== undefined ? draft.vertexProject : savedV.vertexProject,
        vertexLocation: draft.vertexLocation !== undefined ? draft.vertexLocation : savedV.vertexLocation,
      }) : undefined;
  const modelBaseUrl = targetApi === "google-vertex" ? P.buildVertexModelBaseUrl(baseUrl, vertex ?? {}) : baseUrl;
  const sameEndpoint = baseUrl === normalizeProviderBaseUrl(savedCustom?.baseUrl ?? saved.baseUrl, targetApi);
  const explicitKey = draft.apiKey?.trim();
  const resolvedKey = explicitKey || (sameEndpoint
    ? (savedCustom ? savedCustom.apiKey : saved.apiKey ?? process.env.KULO_API_KEY?.trim() ?? process.env.OPENAI_API_KEY?.trim()) : undefined);
  const authHeaders = resolvedKey ? PC.providerAuthHeaders(targetApi, resolvedKey, { azureDual: true }) : {};

  let availableModels: string[] = [];
  if (targetApi !== "google-vertex") {
    try {
      const mRes = await modelFetch(PC.providerModelsUrl(targetApi, baseUrl), {
        method: "GET", headers: { Accept: "application/json", ...authHeaders }, signal: probeSignal(P.MODEL_TIMEOUTS.connectMs, signal),
      });
      if (mRes.ok) {
        const json = (await mRes.json()) as { data?: Array<{ id?: unknown }>; models?: Array<{ name?: unknown; id?: unknown }> };
        const seen = new Set<string>();
        for (const item of Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : []) {
          const rawId = typeof item?.id === "string" ? item.id : "name" in item && typeof item.name === "string" ? item.name.replace(/^models\//, "") : "";
          if (rawId.trim()) { seen.add(rawId.trim()); if (seen.size >= 200) break; }
        }
        availableModels = [...seen];
      }
    } catch {}
  }

  const start = Date.now();
  const redactList = resolvedKey ? [resolvedKey] : [];
  const failDetail = (detail: string, latencyMs: number): P.ModelProbeResult => {
    const d = P.describeKuloError({ reason: "model_error", detail, modelId: model });
    return compact({ ok: false as const, latencyMs, baseUrl, model, availableModels, title: d.title, error: d.hint, rawDetail: d.rawDetail, checkedAt: Date.now() });
  };
  try {
    const spec = probeSpec(targetApi, baseUrl, modelBaseUrl, model);
    const res = await modelFetch(spec.endpoint, {
      method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json", ...authHeaders, ...goSessionHeaders(spec.endpoint) },
      body: JSON.stringify(spec.body), signal: probeSignal(P.MODEL_TIMEOUTS.totalMs, signal),
    });
    const latencyMs = Math.max(0, Date.now() - start);
    if (res.ok) return { ok: true, latencyMs, baseUrl, model, availableModels, checkedAt: Date.now() };
    const bodyText = P.redactSensitiveText(await res.text().catch(() => ""), redactList);
    if (!sameEndpoint && !explicitKey && (res.status === 401 || res.status === 403)) {
      return {
        ok: false, latencyMs, baseUrl, model, availableModels, title: "需要重新输入接口密钥",
        error: "网关地址已变更，为保护已保存的密钥不被发送到新地址，请填写新网关的接口密钥后再检测。",
        rawDetail: `${res.status}: ${bodyText}`.slice(0, 1000), checkedAt: Date.now(),
      };
    }
    return failDetail(`${res.status}${bodyText ? `: ${bodyText}` : ""}`, latencyMs);
  } catch (err) {
    return failDetail(P.redactSensitiveText(err instanceof Error ? err.message : String(err), redactList), Math.max(0, Date.now() - start));
  }
}
