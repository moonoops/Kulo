import type { Api, AssistantMessage, Context, Model, Models, ModelsApiStreamOptions, ModelsSimpleStreamOptions, StreamOptions } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import * as P from "@kulo/protocol";
import { asRecord, compact } from "./core/validation.js";
import * as R from "./model-native-replay.js";
import { GOOGLE_APIS } from "./provider-connections.js";
import { sanitizeSearchSources } from "./search-sources.js";
import { normalizeWebSourceUrl, sanitizeSearchSuggestions, webSourceId } from "./web-content.js";

type Obj = Record<string, unknown>;
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const clip = (v: unknown, n: number) => (typeof v === "string" ? v.trim().slice(0, n) || undefined : undefined);
const RESPONSES_APIS = new Set(["openai-responses", "azure-openai-responses", "openai-codex-responses"]);
const VISIT_KEYS = ["response", "item", "output", "content", "annotations", "annotation", "delta", "citation", "content_block", "candidates", "message"] as const;
const DELTA_TEXT_KEYS: Record<string, string> = { text_delta: "text", thinking_delta: "thinking", signature_delta: "signature" };
const OVERFLOW_ERR = "模型原生搜索历史超过保存上限，无法完整重放，请新建对话重试。";

export interface NativeSearchMessage extends AssistantMessage {
  kuloSearchSources?: P.WebSource[];
  kuloSearchSuggestions?: string[];
  kuloNativeContent?: R.NativeContentEnvelope;
}
interface NativeToolsModelsOptions { getNativeTools: (provider: string, modelId: string) => P.ModelNativeTools | undefined; fetch?: typeof fetch; }
type StreamOpts = (ModelsSimpleStreamOptions | ModelsApiStreamOptions<Api>) & { disableNativeTools?: boolean };

const hasHost = (baseUrl: string, exact: string, suffix: string) => {
  try { const h = new URL(baseUrl).hostname; return h === exact || h.endsWith(suffix); } catch { return false; }
};
const isOpenRouter = (m: Pick<Model<Api>, "baseUrl">) => hasHost(m.baseUrl, "openrouter.ai", ".openrouter.ai");
const isXai = (m: Pick<Model<Api>, "baseUrl" | "provider">) => m.provider === "xai" || hasHost(m.baseUrl, "api.x.ai", ".x.ai");

export const supportsNativeWebSearch = (api: string, model?: Pick<Model<Api>, "baseUrl" | "provider">): boolean =>
  RESPONSES_APIS.has(api) || GOOGLE_APIS.has(api) || api === "anthropic-messages"
  || (api === "openai-completions" && Boolean(model && isOpenRouter(model)));

function withoutExternalSearch(tools: unknown[]): unknown[] {
  return tools.flatMap((v) => {
    const t = asRecord(v);
    if (!t) return [v];
    if ((t.type === "function" && (t.name === "web_search" || asRecord(t.function)?.name === "web_search")) || (t.name === "web_search" && !t.type)) return [];
    if (Array.isArray(t.functionDeclarations)) {
      const decls = t.functionDeclarations.filter((d) => asRecord(d)?.name !== "web_search");
      return decls.length ? [{ ...t, functionDeclarations: decls }] : [];
    }
    return [v];
  });
}

export function addNativeWebSearch(payload: unknown, model: Model<Api>): unknown {
  const body = asRecord(payload);
  if (!body) throw new Error("模型原生工具请求格式无效。");
  if (GOOGLE_APIS.has(model.api)) {
    const config = { ...asRecord(body.config) };
    const tools = withoutExternalSearch(arr(config.tools));
    if (tools.some((v) => arr(asRecord(v)?.functionDeclarations).length > 0)) {
      throw new Error("当前 Google generateContent 接口不支持将联网搜索与智能体函数工具同时使用，请关闭此模型的原生联网搜索。");
    }
    config.tools = tools.some((v) => asRecord(v)?.googleSearch !== undefined) ? tools : [...tools, { googleSearch: {} }];
    const tc = asRecord(config.toolConfig);
    if (tc) {
      const { functionCallingConfig: _drop, ...rest } = tc;
      if (Object.keys(rest).length) config.toolConfig = rest; else delete config.toolConfig;
    }
    return { ...body, config };
  }
  const tools = withoutExternalSearch(arr(body.tools));
  if (isOpenRouter(model) && (model.api === "openai-completions" || model.api === "anthropic-messages")) {
    const plugins = arr(body.plugins);
    const out: Obj = { ...body, plugins: plugins.some((p) => asRecord(p)?.id === "web") ? plugins : [...plugins, { id: "web" }] };
    if (Array.isArray(body.tools)) { if (tools.length) out.tools = tools; else delete out.tools; }
    return out;
  }
  if (model.api === "anthropic-messages") {
    const present = tools.some((v) => typeof asRecord(v)?.type === "string" && String(asRecord(v)?.type).startsWith("web_search_"));
    return { ...body, tools: present ? tools : [...tools, { type: "web_search_20250305", name: "web_search", max_uses: 3 }] };
  }
    if (RESPONSES_APIS.has(model.api)) {
      if (isXai(model)) {
        const missing = ["web_search", "x_search"]
          .filter((tp) => !tools.some((v) => asRecord(v)?.type === tp))
          .map((type) => ({ type }));
        return { ...body, tools: [...tools, ...missing] };
      }
      const nativeType = isOpenRouter(model) ? "openrouter:web_search" : "web_search";
      const present = tools.some((v) => [nativeType, "web_search_preview", "web_search_2025_08_26"].includes(String(asRecord(v)?.type)));
      return {
        ...body,
        tools: present ? tools : [...tools, { type: nativeType }],
        include: [...new Set([...arr(body.include), "web_search_call.action.sources"])],
      };
    }
  throw new Error("当前模型接口不支持配置联网搜索，请关闭原生工具或更换模型接口。");
}

class NativeSearchCapture {
  readonly #sources = new Map<string, P.WebSource>();
  readonly #results = new Map<string, P.WebSource>();
  readonly blocks = new Map<number, Obj>();
  readonly #inputs = new Map<number, string>();
  #rawBytes = 0; #rawOverflow = false;
  suggestion?: string; failure?: string;

  begin() { this.blocks.clear(); this.#inputs.clear(); this.#rawBytes = 0; this.#rawOverflow = false; }
  sources() { return sanitizeSearchSources([...this.#sources.values()]); }
  rawBlocks(): Obj[] {
    if (this.#rawOverflow) throw new Error(OVERFLOW_ERR);
    return structuredClone([...this.blocks].sort(([a], [b]) => a - b).map(([, b]) => b));
  }
  #reserve(bytes: number) {
    if ((this.#rawBytes += bytes) > R.MAX_NATIVE_CONTENT_BYTES) {
      this.#rawOverflow = true;
      this.failure = OVERFLOW_ERR;
      return false;
    }
    return true;
  }
  #add(urlValue: unknown, titleValue?: unknown, snippetValue?: unknown, cited = true) {
    const url = normalizeWebSourceUrl(urlValue);
    if (!url) return;
    const prior = this.#sources.get(url) ?? this.#results.get(url);
    const source: P.WebSource = compact({
      id: webSourceId(url), title: clip(titleValue, 300) ?? prior?.title ?? new URL(url).hostname,
      url, snippet: clip(snippetValue, 2_000) ?? prior?.snippet, fetchedAt: Date.now(),
    });
    const target = cited ? this.#sources : this.#results;
    if (target.size < 40 || target.has(url)) target.set(url, source);
  }

  observe(value: unknown) {
    const ev = asRecord(value);
    if (!ev) return;
    const idx = typeof ev.index === "number" ? ev.index : undefined;
    if (ev.type === "content_block_start" && idx !== undefined && asRecord(ev.content_block) && this.#reserve(Buffer.byteLength(JSON.stringify(ev.content_block), "utf8"))) {
      this.blocks.set(idx, structuredClone(ev.content_block as Obj));
    } else if (ev.type === "content_block_delta" && idx !== undefined) {
      const d = asRecord(ev.delta); const b = this.blocks.get(idx);
      const dk = typeof d?.type === "string" ? DELTA_TEXT_KEYS[d.type] : undefined;
      if (d?.type === "input_json_delta" && typeof d.partial_json === "string" && this.#reserve(Buffer.byteLength(d.partial_json, "utf8"))) {
        this.#inputs.set(idx, (this.#inputs.get(idx) ?? "") + d.partial_json);
      } else if (b && dk && typeof d?.[dk] === "string" && this.#reserve(Buffer.byteLength(d[dk] as string, "utf8"))) {
        b[dk] = `${typeof b[dk] === "string" ? b[dk] : ""}${d[dk]}`;
      } else if (b && d?.type === "citations_delta" && d.citation && this.#reserve(Buffer.byteLength(JSON.stringify(d.citation), "utf8"))) {
        b.citations = [...arr(b.citations), structuredClone(d.citation)];
      }
    } else if (ev.type === "content_block_stop" && idx !== undefined && this.#inputs.has(idx)) {
      const b = this.blocks.get(idx);
      if (b) { try { b.input = JSON.parse(this.#inputs.get(idx)!); } catch { this.failure = "原生搜索返回了无效工具参数。"; } }
    }
    this.#visit(ev, 0);
  }

  #visit(value: unknown, depth: number) {
    if (depth > 9) return;
    if (Array.isArray(value)) { for (const item of value.slice(0, 100)) this.#visit(item, depth + 1); return; }
    const item = asRecord(value);
    if (!item) return;
    if (Array.isArray(item.citations)) for (const e of item.citations.slice(0, 60)) if (typeof e === "string") this.#add(e);
    if (item.type === "url_citation" || item.type === "web_search_result_location") {
      const c = asRecord(item.url_citation) ?? item;
      this.#add(c.url, c.title, c.cited_text);
    } else if (item.type === "web_search_result") this.#add(item.url, item.title, item.snippet, false);
    else if (item.type === "web_search_call") {
      if (item.status === "failed") this.failure = "模型原生搜索调用失败，请重试。";
      for (const r of arr(asRecord(item.action)?.sources)) { const s = asRecord(r); this.#add(s?.url, s?.title, s?.snippet, false); }
    } else if (item.type === "web_search_tool_result_error") {
      const code = typeof item.error_code === "string" && /^[a-z_]{1,80}$/.test(item.error_code) ? `（${item.error_code}）` : "";
      this.failure = `模型原生搜索未完成${code}。`;
    }
    const g = asRecord(item.groundingMetadata ?? item.grounding_metadata);
    if (g) {
      const supports = arr(g.groundingSupports ?? g.grounding_supports);
      arr(g.groundingChunks ?? g.grounding_chunks).forEach((v, i) => {
        const web = asRecord(asRecord(v)?.web);
        const matched = supports.filter((s) => arr(asRecord(s)?.groundingChunkIndices ?? asRecord(s)?.grounding_chunk_indices).includes(i));
        this.#add(web?.uri ?? web?.url, web?.title, matched.map((s) => clip(asRecord(asRecord(s)?.segment)?.text, 2_000)).filter(Boolean).join("\n"), matched.length > 0);
      });
      const entry = asRecord(g.searchEntryPoint ?? g.search_entry_point);
      const html = clip(entry?.renderedContent ?? entry?.rendered_content, 24_001);
      if (html) this.suggestion = sanitizeSearchSuggestions(html) || undefined;
    }
    for (const key of VISIT_KEYS) if (item[key] !== undefined) this.#visit(item[key], depth + 1);
  }
}

const failureMessage = (model: Model<Api>, error: unknown): AssistantMessage => ({
  role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
  stopReason: "error", errorMessage: error instanceof Error ? error.message : "模型原生工具请求失败。", timestamp: Date.now(),
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
});

function mergeAssistant(previous: AssistantMessage | undefined, current: AssistantMessage): AssistantMessage {
  if (!previous) return current;
  const usage = { ...current.usage, cost: { ...current.usage.cost } };
  for (const k of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const) usage[k] += previous.usage[k];
  for (const k of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) usage.cost[k] += previous.usage.cost[k];
  return { ...current, content: [...previous.content, ...current.content], usage, timestamp: previous.timestamp };
}

const nativePartial = (msg: AssistantMessage): AssistantMessage => ({
  ...msg, content: msg.content.map((b) => (b.type === "thinking" ? (({ thinkingSignature: _s, redacted: _r, ...rest }) => rest)(b) : { ...b })),
});

function nativeStream(
  models: Models, method: "stream" | "streamSimple", model: Model<Api>, context: Context,
  options: ModelsSimpleStreamOptions | ModelsApiStreamOptions<Api> | undefined, config: NativeToolsModelsOptions, webSearch: boolean,
): AssistantMessageEventStream {
  const stream = new AssistantMessageEventStream();
  const capture = new NativeSearchCapture();
  void (async () => {
    let previous: AssistantMessage | undefined; let continuation: unknown[] | undefined;
    let messages: unknown[] | undefined; let nativeBlocks: Obj[] = []; let replay: R.NativeReplay | undefined;
    try {
      replay = model.api === "anthropic-messages" ? R.prepareNativeReplay(context, model) : undefined;
      for (let attempt = 0; attempt < 3; attempt++) {
        options?.signal?.throwIfAborted();
        capture.begin();
        const request: StreamOptions = {
          ...options,
          ...(config.fetch && !GOOGLE_APIS.has(model.api) && !options?.fetch ? { fetch: config.fetch } : {}),
          ...(model.api === "openai-codex-responses" && !options?.transport ? { transport: "sse" as const } : {}),
          ...(model.api === "anthropic-messages" ? { disableContinuation: true } : {}),
          onPayload: async (value, chosen) => {
            const input = asRecord((await options?.onPayload?.(value, chosen)) ?? value);
            if (!input) throw new Error("模型原生工具请求格式无效。");
            const restored = replay?.restore(input) ?? input;
            const payload = webSearch ? addNativeWebSearch(restored, chosen) : restored;
            const body = asRecord(payload)!;
            if (chosen.api === "anthropic-messages") {
              if (continuation) return { ...body, messages: continuation };
              messages = arr(body.messages);
            }
            return payload;
          },
          onProviderStreamEvent: async (value, chosen) => { await options?.onProviderStreamEvent?.(value, chosen); capture.observe(value); },
        };
        const upstream = method === "streamSimple"
          ? models.streamSimple(model, replay?.context ?? context, request as ModelsSimpleStreamOptions)
          : models.stream(model, replay?.context ?? context, request as ModelsApiStreamOptions<Api>);
        let result: AssistantMessage | undefined;
        for await (const ev of upstream) {
          if (ev.type === "done" || ev.type === "error") result = ev.type === "done" ? ev.message : ev.error;
          else {
            const partial = previous ? mergeAssistant(previous, ev.partial) : ev.partial;
            stream.push(model.api === "anthropic-messages" ? { ...ev, partial: nativePartial(partial) } : previous ? { ...ev, partial } : ev);
          }
        }
        result ??= await upstream.result();
        options?.signal?.throwIfAborted();
        if (model.api === "anthropic-messages") { nativeBlocks = [...nativeBlocks, ...capture.rawBlocks()]; R.assertNativeContentSize(nativeBlocks); }
        if (model.api === "anthropic-messages" && result.rawStopReason === "pause_turn" && !capture.failure) {
          const blocks = [...capture.blocks].sort(([a], [b]) => a - b).map(([, v]) => v);
          if (!blocks.length || !messages || attempt === 2) throw new Error("模型原生搜索尚未完成，请重试。");
          continuation = [...(continuation ?? messages), { role: "assistant", content: blocks }];
          previous = mergeAssistant(previous, result);
          continue;
        }
        const complete = mergeAssistant(previous, result) as NativeSearchMessage;
        if (capture.failure && !["error", "aborted"].includes(complete.stopReason)) {
          complete.stopReason = "error";
          complete.errorMessage = capture.failure;
        }
        if (!["error", "aborted", "length", "pending", "deferred"].includes(complete.stopReason)) {
          if (RESPONSES_APIS.has(model.api)) {
            complete.content = complete.content.map((b) => (b.type === "text" ? { ...b, text: P.sanitizeMarkdownTrackingLinks(b.text) } : b));
          }
          const sources = capture.sources();
          if (sources.length) {
            complete.kuloSearchSources = sources;
            if (capture.suggestion) complete.kuloSearchSuggestions = [capture.suggestion];
          }
          if (model.api === "anthropic-messages" && nativeBlocks.some((b) => b.type === "server_tool_use" || b.type === "web_search_tool_result" || arr(b.citations).length > 0)) {
            R.assertNativeBlocksMatch(nativeBlocks, complete, model);
            complete.kuloNativeContent = compact({
              version: 1 as const, provider: model.provider, api: "anthropic-messages" as const, model: model.id,
              responseId: complete.responseId || undefined, contentHash: R.nativeContentHash(complete.content), blocks: nativeBlocks,
            });
          }
        }
        stream.push(complete.stopReason === "error" || complete.stopReason === "aborted"
          ? { type: "error", reason: complete.stopReason, error: complete }
          : { type: "done", reason: complete.stopReason as "stop" | "length" | "toolUse" | "deferred", message: complete });
        stream.end(complete);
        return;
      }
    } catch (error) {
      const msg = failureMessage(model, error);
      if (options?.signal?.aborted) msg.stopReason = "aborted";
      stream.push({ type: "error", reason: msg.stopReason as "error" | "aborted", error: msg });
      stream.end(msg);
    } finally { replay?.release(); }
  })();
  return stream;
}

export function withNativeToolsModels(models: Models, config: NativeToolsModelsOptions): Models {
  return new Proxy(models, {
    get(target, property) {
      if (property === "stream" || property === "streamSimple" || property === "complete" || property === "completeSimple") {
        return (model: Model<Api>, context: Context, options?: StreamOpts) => {
          const bypass = Boolean(options?.disableNativeTools);
          const clean = bypass && options ? (({ disableNativeTools: _drop, ...rest }) => rest)(options) : options;
          const forward = () => (target[property] as (...a: unknown[]) => unknown).call(target, model, context, clean);
          if (bypass) return forward();
          const compatible = supportsNativeWebSearch(model.api, model)
            && (!GOOGLE_APIS.has(model.api) || !context.tools?.some((t) => t.name !== "web_search"));
          const webSearch = compatible && Boolean(config.getNativeTools(model.provider, model.id)?.webSearch);
          const hasNativeHistory = model.api === "anthropic-messages" && context.messages.some((m) =>
            m.role === "assistant" && m.provider === model.provider && m.api === model.api && m.model === model.id && (m as NativeSearchMessage).kuloNativeContent !== undefined);
          if (!webSearch && !hasNativeHistory) return forward();
          const res = nativeStream(target, property === "streamSimple" || property === "completeSimple" ? "streamSimple" : "stream", model, context, clean, config, webSearch);
          return property === "complete" || property === "completeSimple" ? res.result() : res;
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
