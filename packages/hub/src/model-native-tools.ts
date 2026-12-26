import { createHash, randomUUID } from "node:crypto";
import type { Api, AssistantMessage, Context, Message, Model, Models, ModelsApiStreamOptions, ModelsSimpleStreamOptions, StreamOptions } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai/utils/transcript";
import type { Agent } from "@earendil-works/pi-durable";
import { sanitizeSurrogates } from "@earendil-works/pi-ai/utils/sanitize-unicode";
import * as P from "@kulo/protocol";
import { asRecord, compact } from "./core/validation.js";
import { GOOGLE_APIS, stableJson } from "./provider-connections.js";
import { sanitizeSearchSources } from "./search-sources.js";
import { normalizeWebSourceUrl, sanitizeSearchSuggestions, webSourceId } from "./web-content.js";

type Obj = Record<string, unknown>;
export const MAX_NATIVE_CONTENT_BYTES = 2 * 1024 * 1024;
const REPLAY_ERROR = "模型原生搜索历史已变更，无法完整重放，请新建对话重试。", OVERFLOW_ERR = "模型原生搜索历史超过保存上限，无法完整重放，请新建对话重试。";
const ENVELOPE_KEYS = new Set(["version", "provider", "api", "model", "responseId", "contentHash", "blocks"]);
const VISIBLE_BLOCK_TYPES = new Set(["text", "tool_use", "thinking", "redacted_thinking"]);
const GOOGLE_SIG_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const RESPONSES_APIS = new Set(["openai-responses", "azure-openai-responses", "openai-codex-responses"]);
const VISIT_KEYS = ["response", "item", "output", "content", "annotations", "annotation", "delta", "citation", "content_block", "candidates", "message"] as const;
const DELTA_TEXT_KEYS: Record<string, string> = { text_delta: "text", thinking_delta: "thinking", signature_delta: "signature" };
const GOOGLE_SLOTS = { thinking: "thinkingSignature", text: "textSignature", toolCall: "thoughtSignature" } as const;

export interface NativeContentEnvelope { version: 1; provider: string; api: "anthropic-messages"; model: string; responseId?: string; contentHash: string; blocks: Obj[] }
export type NativeContentMessage = AssistantMessage & { kuloNativeContent?: NativeContentEnvelope };
export interface NativeOpaqueField { owner: Record<string, unknown>; field: string; path: Array<string | number> }
export interface NativeReplay { context: Context; restore: (payload: Record<string, unknown>) => Record<string, unknown>; active: boolean; release: () => void }
export interface NativeSearchMessage extends AssistantMessage {
  kuloSearchSources?: P.WebSource[]; kuloSearchSuggestions?: string[]; kuloNativeContent?: NativeContentEnvelope;
  /** pause_turn usage sums multiple requests. Keep for billing, never use as a context anchor. */
  kuloAggregatedUsage?: true;
}
interface NativeToolsModelsOptions { getNativeTools: (provider: string, modelId: string) => P.ModelNativeTools | undefined; fetch?: typeof fetch }
type StreamOpts = (ModelsSimpleStreamOptions | ModelsApiStreamOptions<Api>) & { disableNativeTools?: boolean };
interface ReplayAnchor { end: string; envelope: NativeContentEnvelope; visible: unknown[] }

const activeReplayAnchors = new Map<string, ReplayAnchor>();
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const clip = (v: unknown, n: number) => (typeof v === "string" ? v.trim().slice(0, n) || undefined : undefined);
const jsonBytes = (v: unknown) => Buffer.byteLength(typeof v === "string" ? v : JSON.stringify(v), "utf8");
const nonEmptyStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isGoogleSig = (v: unknown): v is string => nonEmptyStr(v) && v.length <= MAX_NATIVE_CONTENT_BYTES && v.length % 4 === 0 && GOOGLE_SIG_RE.test(v);
const isOpaqueSig = (v: unknown): v is string => nonEmptyStr(v) && v.length <= MAX_NATIVE_CONTENT_BYTES && !/^\s*[\[{]/.test(v);

// Provider replay depends on the exact original order, including tool schemas
// and opaque signed blocks. The native envelope hash below uses canonical JSON.
export const prefixDigest = (x: unknown) => createHash("sha256").update(JSON.stringify(x ?? null)).digest("hex");

export function signedEnd(messages: readonly Message[]) {
  return messages.findLastIndex(m => m.role === "assistant" && m.content.some(c =>
    (c.type === "thinking" && !!c.thinkingSignature) || (c.type === "toolCall" && !!c.thoughtSignature)));
}

// A privacy transform can invalidate a whole signed chain. Never retain the
// signature while changing its earlier images, reasoning or tool ordering.
export function signedPrefixChanged(before: readonly Message[], after: readonly Message[]) {
  const end = signedEnd(before);
  if (end < 0) return false;
  const through = (m: readonly Message[], i: number) => m.slice(0, i + 1).filter(v => v.role !== "system");
  return prefixDigest(through(before, end)) !== prefixDigest(through(after, signedEnd(after)));
}

export function fingerprint(request: Parameters<Models["streamSimple"]>[1], payload?: unknown) {
  const body = asRecord(payload), head = getCurrentSystemMessage(request.messages);
  const messages = body?.input ?? body?.messages ?? body?.contents;
  const history = Array.isArray(messages) ? messages : request.messages.filter(m => m.role !== "system");
  return {
    systemHash: prefixDigest(body?.instructions ?? body?.system ?? body?.systemInstruction ?? [head?.content, head?.sections]),
    toolsHash: prefixDigest(body?.tools ?? head?.toolsAdded), messageDigests: history.map(prefixDigest),
  };
}

// A provider replacement (including re-login) or process restart invalidates
// the sharing proof. Never fingerprint a key or other credential material.
const providerInstances = new WeakMap<object, string>();
export function prefixConfiguration(agent: Agent, models: Models, model?: Model<Api>) {
  const provider = model && models.getProvider(model.provider);
  if (provider && !providerInstances.has(provider)) providerInstances.set(provider, randomUUID());
  return prefixDigest([provider ? providerInstances.get(provider) : randomUUID(),
    agent.model, model?.api, model?.baseUrl, model?.thinkingLevelMap, agent.thinkingLevel,
    agent.tools.map(t => [t.name, t.description, t.parameters]), agent.instructions]);
}

export function unsafePrefixBody(payload: unknown) {
  const body = asRecord(payload);
  return !body || !Array.isArray(body.input ?? body.messages) ||
    Boolean(body.previous_response_id || body.conversation || body.container || body.thread_id ||
      (Array.isArray(body.tools) && body.tools.some(t => asRecord(t)?.type !== "function")));
}

export const nativeContentHash = (content: AssistantMessage["content"]): string =>
  createHash("sha256").update(stableJson(content)).digest("hex");

export function assertNativeContentSize(value: unknown): void {
  if ((Array.isArray(value) && value.length > 1000) || jsonBytes(value) > MAX_NATIVE_CONTENT_BYTES) throw new Error(OVERFLOW_ERR);
}

function parseEnvelope(value: unknown): NativeContentEnvelope | undefined {
  const env = asRecord(value);
  if (!env || env.version !== 1 || env.api !== "anthropic-messages"
    || Object.keys(env).some((k) => !ENVELOPE_KEYS.has(k))
    || !nonEmptyStr(env.provider) || env.provider.length > 200
    || !nonEmptyStr(env.model) || env.model.length > 500
    || typeof env.contentHash !== "string" || !/^[a-f0-9]{64}$/.test(env.contentHash)
    || (env.responseId !== undefined && (typeof env.responseId !== "string" || env.responseId.length > 500))
    || !Array.isArray(env.blocks) || !env.blocks.length || env.blocks.length > 1000
    || env.blocks.some((b) => typeof asRecord(b)?.type !== "string")) return undefined;
  assertNativeContentSize(env);
  return env as unknown as NativeContentEnvelope;
}

const visibleWireContent = (content: AssistantMessage["content"], model: Model<Api>): unknown[] =>
  content.flatMap((b): unknown[] => {
    if (b.type === "text") return b.text.trim() ? [["text", sanitizeSurrogates(b.text)]] : [];
    if (b.type === "toolCall") return [["tool_use", b.id, b.name.toLowerCase(), b.arguments ?? {}]];
    if (b.redacted) return [["redacted_thinking", b.thinkingSignature]];
    if (!b.thinking.trim() && !b.thinkingSignature?.trim()) return [];
    return b.thinkingSignature?.trim() || asRecord(model.compat)?.allowEmptySignature === true
      ? [["thinking", sanitizeSurrogates(b.thinking), b.thinkingSignature ?? ""]]
      : [["text", sanitizeSurrogates(b.thinking)]];
  });

const wireContent = (content: unknown[]): unknown[] =>
  content.flatMap((v): unknown[] => {
    const b = asRecord(v);
    if (!b) return [];
    if (b.type === "text") return typeof b.text === "string" && b.text.trim() ? [["text", b.text]] : [];
    if (b.type === "tool_use") return [["tool_use", b.id, String(b.name).toLowerCase(), b.input ?? {}]];
    if (b.type === "thinking") return [["thinking", b.thinking, b.signature]];
    if (b.type === "redacted_thinking") return [["redacted_thinking", b.data]];
    return [["unknown", b.type]];
  });

export function assertNativeBlocksMatch(blocks: Obj[], message: AssistantMessage, model: Model<Api>): void {
  if (stableJson(wireContent(blocks.filter((b) => VISIBLE_BLOCK_TYPES.has(String(b.type))))) !== stableJson(visibleWireContent(message.content, model)))
    throw new Error(REPLAY_ERROR);
}

const matchesEnvelope = (env: NativeContentEnvelope | undefined, msg: Obj): env is NativeContentEnvelope =>
  Boolean(env && env.provider === msg.provider && env.api === msg.api && env.model === msg.model
    && env.responseId === msg.responseId && env.contentHash === nativeContentHash(msg.content as AssistantMessage["content"]));

function matchReplayAnchor(blocks: unknown[], startIdx: number, anchors: Map<string, ReplayAnchor>) {
  const marker = asRecord(blocks[startIdx]), anchor = marker?.type === "text" && typeof marker.text === "string" ? anchors.get(marker.text) : undefined;
  if (!anchor) return undefined;
  const end = blocks.findIndex((c, after) => after > startIdx && asRecord(c)?.type === "text" && asRecord(c)?.text === anchor.end);
  if (end < 0 || stableJson(wireContent(blocks.slice(startIdx + 1, end))) !== stableJson(anchor.visible)) throw new Error(REPLAY_ERROR);
  return { anchor, end };
}

const addOpaque = (
  out: NativeOpaqueField[], owner: Obj | undefined, field: string, path: Array<string | number>, check: (v: unknown) => boolean = nonEmptyStr,
) => void (owner && check(owner[field]) && out.push({ owner, field, path: [...path, field] }));

export function nativeAssistantOpaqueFields(value: unknown): NativeOpaqueField[] {
  const msg = asRecord(value);
  if (msg?.role !== "assistant" || !Array.isArray(msg.content)) return [];
  const fields: NativeOpaqueField[] = [];
  if (GOOGLE_APIS.has(String(msg.api))) {
    msg.content.forEach((it, i) => {
      const b = asRecord(it), slot = b ? GOOGLE_SLOTS[b.type as keyof typeof GOOGLE_SLOTS] : undefined;
      if (slot) addOpaque(fields, b, slot, ["content", i], isGoogleSig);
    });
    return fields;
  }
  if ((msg.api === "anthropic-messages" || msg.api === "bedrock-converse-stream") && msg.kuloNativeContent === undefined) {
    msg.content.forEach((it, i) => void (asRecord(it)?.type === "thinking" && addOpaque(fields, asRecord(it), "thinkingSignature", ["content", i], isOpaqueSig)));
    return fields;
  }
  const env = msg.api === "anthropic-messages" ? parseEnvelope(msg.kuloNativeContent) : undefined;
  if (!matchesEnvelope(env, msg)) return [];
  assertNativeBlocksMatch(env.blocks, msg as unknown as AssistantMessage, { compat: { allowEmptySignature: true } } as Model<Api>);
  const sigs = new Set<string>();
  env.blocks.forEach((b, i) => {
    const bp = ["kuloNativeContent", "blocks", i];
    if (b.type === "thinking" || b.type === "redacted_thinking") {
      const fk = b.type === "thinking" ? "signature" : "data";
      addOpaque(fields, b, fk, bp);
      if (typeof b[fk] === "string") sigs.add(b[fk] as string);
    } else if (b.type === "web_search_tool_result")
      arr(b.content).forEach((it, j) => void (asRecord(it)?.type === "web_search_result" && addOpaque(fields, asRecord(it), "encrypted_content", [...bp, "content", j])));
    else if (b.type === "text")
      arr(b.citations).forEach((it, j) => void (asRecord(it)?.type === "web_search_result_location" && addOpaque(fields, asRecord(it), "encrypted_index", [...bp, "citations", j])));
  });
  msg.content.forEach((it, i) => {
    const b = asRecord(it);
    if (b?.type === "thinking" && typeof b.thinkingSignature === "string" && sigs.has(b.thinkingSignature)) addOpaque(fields, b, "thinkingSignature", ["content", i]);
  });
  return fields;
}

export function nativeWireOpaqueFields(value: unknown): NativeOpaqueField[] {
  const payload = asRecord(value), fields: NativeOpaqueField[] = [];
  arr(payload?.contents).forEach((it, ci) => {
    const c = asRecord(it);
    if (c?.role === "model") arr(c.parts).forEach((p, pi) => addOpaque(fields, asRecord(p), "thoughtSignature", ["contents", ci, "parts", pi], isGoogleSig));
  });
  const pushSig = (b: Obj | undefined, mi: number, bi: number, checkOpaque: boolean) => {
    const fk = b?.type === "thinking" ? "signature" : b?.type === "redacted_thinking" ? "data" : undefined;
    if (fk) addOpaque(fields, b, fk, ["messages", mi, "content", bi], checkOpaque ? isOpaqueSig : nonEmptyStr);
  };
  arr(payload?.messages).forEach((it, mi) => {
    const msg = asRecord(it);
    if (msg?.role !== "assistant" || !Array.isArray(msg.content)) return;
    for (let i = 0; i < msg.content.length; i++) {
      const matched = matchReplayAnchor(msg.content, i, activeReplayAnchors);
      if (!matched) pushSig(asRecord(msg.content[i]), mi, i, true);
      else {
        for (let bi = i + 1; bi < matched.end; bi++) pushSig(asRecord(msg.content[bi]), mi, bi, false);
        i = matched.end;
      }
    }
  });
  return fields;
}

export function prepareNativeReplay(context: Context, model: Model<Api>): NativeReplay {
  const noop: NativeReplay = { context, restore: (p) => p, active: false, release: () => {} };
  if (model.api !== "anthropic-messages") return noop;
  const anchors = new Map<string, ReplayAnchor>(), prefix = `kulo-native-replay:${randomUUID()}:`;
  const messages = context.messages.map((msg) => {
    if (msg.role !== "assistant" || msg.provider !== model.provider || msg.api !== model.api || msg.model !== model.id) return msg;
    const stored = (msg as NativeContentMessage).kuloNativeContent;
    if (stored === undefined) return msg;
    const env = parseEnvelope(stored);
    if (!matchesEnvelope(env, msg as unknown as Obj)) throw new Error(REPLAY_ERROR);
    const [start, end] = [`${prefix}${anchors.size}:start`, `${prefix}${anchors.size}:end`];
    anchors.set(start, { end, envelope: env, visible: structuredClone(visibleWireContent(msg.content, model)) });
    return { ...msg, content: [{ type: "text" as const, text: start }, ...structuredClone(msg.content), { type: "text" as const, text: end }] };
  });
  if (!anchors.size) return noop;
  anchors.forEach((a, m) => activeReplayAnchors.set(m, a));
  return {
    context: { ...context, messages }, active: true,
    release: () => void [...anchors.keys()].forEach((m) => activeReplayAnchors.delete(m)),
    restore: (payload) => {
      if (!Array.isArray(payload.messages)) throw new Error(REPLAY_ERROR);
      const restored = payload.messages.map((value) => {
        const msg = asRecord(value);
        if (msg?.role !== "assistant" || !Array.isArray(msg.content)) return value;
        const content: unknown[] = [];
        for (let i = 0; i < msg.content.length; i++) {
          const matched = matchReplayAnchor(msg.content, i, anchors);
          if (!matched) content.push(msg.content[i]);
          else {
            content.push(...structuredClone(matched.anchor.envelope.blocks));
            i = matched.end;
          }
        }
        return { ...msg, content };
      });
      if (JSON.stringify(restored).includes(prefix)) throw new Error(REPLAY_ERROR);
      return { ...payload, messages: restored };
    },
  };
}

const hasHost = (baseUrl: string, exact: string, suffix: string) => {
  try {
    const h = new URL(baseUrl).hostname;
    return h === exact || h.endsWith(suffix);
  } catch {
    return false;
  }
};
const isOpenRouter = (m: Pick<Model<Api>, "baseUrl">) => hasHost(m.baseUrl, "openrouter.ai", ".openrouter.ai");
const isXai = (m: Pick<Model<Api>, "baseUrl" | "provider">) => m.provider === "xai" || hasHost(m.baseUrl, "api.x.ai", ".x.ai");

export const supportsNativeWebSearch = (api: string, model?: Pick<Model<Api>, "baseUrl" | "provider">): boolean =>
  RESPONSES_APIS.has(api) || GOOGLE_APIS.has(api) || api === "anthropic-messages"
  || (api === "openai-completions" && Boolean(model && isOpenRouter(model)));

const withoutExternalSearch = (tools: unknown[]) =>
  tools.flatMap((v) => {
    const t = asRecord(v);
    if (!t) return [v];
    if ((t.type === "function" && (t.name === "web_search" || asRecord(t.function)?.name === "web_search")) || (t.name === "web_search" && !t.type)) return [];
    if (!Array.isArray(t.functionDeclarations)) return [v];
    const decls = t.functionDeclarations.filter((d) => asRecord(d)?.name !== "web_search");
    return decls.length ? [{ ...t, functionDeclarations: decls }] : [];
  });

export function addNativeWebSearch(payload: unknown, model: Model<Api>): unknown {
  const body = asRecord(payload);
  if (!body) throw new Error("模型原生工具请求格式无效。");
  if (GOOGLE_APIS.has(model.api)) {
    const config = { ...asRecord(body.config) }, tools = withoutExternalSearch(arr(config.tools));
    if (tools.some((v) => arr(asRecord(v)?.functionDeclarations).length > 0))
      throw new Error("当前 Google generateContent 接口不支持将联网搜索与智能体函数工具同时使用，请关闭此模型的原生联网搜索。");
    config.tools = tools.some((v) => asRecord(v)?.googleSearch !== undefined) ? tools : [...tools, { googleSearch: {} }];
    const { functionCallingConfig: _drop, ...rest } = asRecord(config.toolConfig) ?? {};
    if (Object.keys(rest).length) config.toolConfig = rest;
    else delete config.toolConfig;
    return { ...body, config };
  }
  const tools = withoutExternalSearch(arr(body.tools));
  if (isOpenRouter(model) && (model.api === "openai-completions" || model.api === "anthropic-messages")) {
    const plugins = arr(body.plugins);
    const out: Obj = { ...body, plugins: plugins.some((p) => asRecord(p)?.id === "web") ? plugins : [...plugins, { id: "web" }] };
    if (Array.isArray(body.tools)) {
      if (tools.length) out.tools = tools;
      else delete out.tools;
    }
    return out;
  }
  if (model.api === "anthropic-messages") {
    const present = tools.some((v) => typeof asRecord(v)?.type === "string" && String(asRecord(v)?.type).startsWith("web_search_"));
    return { ...body, tools: present ? tools : [...tools, { type: "web_search_20250305", name: "web_search", max_uses: 3 }] };
  }
  if (RESPONSES_APIS.has(model.api)) {
    if (isXai(model)) {
      const missing = ["web_search", "x_search"].filter((tp) => !tools.some((v) => asRecord(v)?.type === tp)).map((type) => ({ type }));
      return { ...body, tools: [...tools, ...missing] };
    }
    const nativeType = isOpenRouter(model) ? "openrouter:web_search" : "web_search";
    const present = tools.some((v) => [nativeType, "web_search_preview", "web_search_2025_08_26"].includes(String(asRecord(v)?.type)));
    return {
      ...body, tools: present ? tools : [...tools, { type: nativeType }],
      include: [...new Set([...arr(body.include), "web_search_call.action.sources"])],
    };
  }
  throw new Error("当前模型接口不支持配置联网搜索，请关闭原生工具或更换模型接口。");
}

class NativeSearchCapture {
  readonly #sources = new Map<string, P.WebSource>(); readonly #results = new Map<string, P.WebSource>();
  readonly #blocks = new Map<number, Obj>(); readonly #inputs = new Map<number, string>();
  #rawBytes = 0; #rawOverflow = false; suggestion?: string; failure?: string;

  begin() {
    this.#blocks.clear();
    this.#inputs.clear();
    this.#rawBytes = 0;
    this.#rawOverflow = false;
  }
  sources = () => sanitizeSearchSources([...this.#sources.values()]);
  rawBlocks(): Obj[] {
    if (this.#rawOverflow) throw new Error(OVERFLOW_ERR);
    return structuredClone([...this.#blocks].sort(([a], [b]) => a - b).map(([, b]) => b));
  }
  #reserve(v: unknown) {
    if ((this.#rawBytes += jsonBytes(v)) <= MAX_NATIVE_CONTENT_BYTES) return true;
    this.#rawOverflow = true;
    this.failure = OVERFLOW_ERR;
    return false;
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
    if (ev.type === "content_block_start" && idx !== undefined && asRecord(ev.content_block) && this.#reserve(ev.content_block)) {
      this.#blocks.set(idx, structuredClone(ev.content_block as Obj));
    } else if (ev.type === "content_block_delta" && idx !== undefined) {
      const [d, b] = [asRecord(ev.delta), this.#blocks.get(idx)];
      const dk = typeof d?.type === "string" ? DELTA_TEXT_KEYS[d.type] : undefined;
      if (d?.type === "input_json_delta" && typeof d.partial_json === "string" && this.#reserve(d.partial_json)) {
        this.#inputs.set(idx, (this.#inputs.get(idx) ?? "") + d.partial_json);
      } else if (b && dk && typeof d?.[dk] === "string" && this.#reserve(d[dk])) b[dk] = `${typeof b[dk] === "string" ? b[dk] : ""}${d[dk]}`;
      else if (b && d?.type === "citations_delta" && d.citation && this.#reserve(d.citation)) b.citations = [...arr(b.citations), structuredClone(d.citation)];
    } else if (ev.type === "content_block_stop" && idx !== undefined && this.#inputs.has(idx) && this.#blocks.has(idx)) {
      try {
        this.#blocks.get(idx)!.input = JSON.parse(this.#inputs.get(idx)!);
      } catch {
        this.failure = "原生搜索返回了无效工具参数。";
      }
    }
    this.#visit(ev, 0);
  }

  #visit(value: unknown, depth: number) {
    if (depth > 9) return;
    if (Array.isArray(value)) return void value.slice(0, 100).forEach((it) => this.#visit(it, depth + 1));
    const item = asRecord(value);
    if (!item) return;
    for (const e of arr(item.citations).slice(0, 60)) if (typeof e === "string") this.#add(e);
    if (item.type === "url_citation" || item.type === "web_search_result_location") {
      const c = asRecord(item.url_citation) ?? item;
      this.#add(c.url, c.title, c.cited_text);
    } else if (item.type === "web_search_result") this.#add(item.url, item.title, item.snippet, false);
    else if (item.type === "web_search_call") {
      if (item.status === "failed") this.failure = "模型原生搜索调用失败，请重试。";
      for (const r of arr(asRecord(item.action)?.sources)) this.#add(asRecord(r)?.url, asRecord(r)?.title, asRecord(r)?.snippet, false);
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

function mergeAssistant(previous: AssistantMessage | undefined, current: AssistantMessage): NativeSearchMessage {
  if (!previous) return current;
  const usage = { ...current.usage, cost: { ...current.usage.cost } };
  for (const k of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const) usage[k] += previous.usage[k];
  for (const k of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) usage.cost[k] += previous.usage.cost[k];
  return { ...current, content: [...previous.content, ...current.content], usage, timestamp: previous.timestamp, kuloAggregatedUsage: true };
}

const nativePartial = (msg: AssistantMessage): AssistantMessage => ({
  ...msg, content: msg.content.map((b) => (b.type === "thinking" ? (({ thinkingSignature: _s, redacted: _r, ...rest }) => rest)(b) : { ...b })),
});

function nativeStream(
  models: Models, method: "stream" | "streamSimple", model: Model<Api>, context: Context,
  options: ModelsSimpleStreamOptions | ModelsApiStreamOptions<Api> | undefined, config: NativeToolsModelsOptions, webSearch: boolean,
): AssistantMessageEventStream {
    const stream = new AssistantMessageEventStream(), capture = new NativeSearchCapture();
  const finish = (msg: AssistantMessage) => {
    stream.push(msg.stopReason === "error" || msg.stopReason === "aborted"
      ? { type: "error", reason: msg.stopReason, error: msg }
      : { type: "done", reason: msg.stopReason as "stop" | "length" | "toolUse" | "deferred", message: msg });
    stream.end(msg);
  };
  void (async () => {
    let [previous, continuation, messages]: [AssistantMessage | undefined, unknown[] | undefined, unknown[] | undefined] = [undefined, undefined, undefined];
    let nativeBlocks: Obj[] = [], replay: NativeReplay | undefined;
    try {
      replay = model.api === "anthropic-messages" ? prepareNativeReplay(context, model) : undefined;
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
            const payload = webSearch ? addNativeWebSearch(replay?.restore(input) ?? input, chosen) : (replay?.restore(input) ?? input);
            const body = asRecord(payload)!;
            if (chosen.api === "anthropic-messages") {
              if (continuation) return { ...body, messages: continuation };
              messages = arr(body.messages);
            }
            return payload;
          },
          onProviderStreamEvent: async (value, chosen) => {
            await options?.onProviderStreamEvent?.(value, chosen);
            capture.observe(value);
          },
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
        const roundBlocks = model.api === "anthropic-messages" ? capture.rawBlocks() : [];
        if (model.api === "anthropic-messages") {
          nativeBlocks = [...nativeBlocks, ...roundBlocks];
          assertNativeContentSize(nativeBlocks);
        }
        if (model.api === "anthropic-messages" && result.rawStopReason === "pause_turn" && !capture.failure) {
          if (!roundBlocks.length || !messages || attempt === 2) throw new Error("模型原生搜索尚未完成，请重试。");
          continuation = [...(continuation ?? messages), { role: "assistant", content: roundBlocks }];
          previous = mergeAssistant(previous, result);
          continue;
        }
        const complete = mergeAssistant(previous, result) as NativeSearchMessage;
        if (capture.failure && !["error", "aborted"].includes(complete.stopReason)) {
          complete.stopReason = "error";
          complete.errorMessage = capture.failure;
        }
        if (!["error", "aborted", "length", "pending", "deferred"].includes(complete.stopReason)) {
          if (RESPONSES_APIS.has(model.api))
            complete.content = complete.content.map((b) => (b.type === "text" ? { ...b, text: P.sanitizeMarkdownTrackingLinks(b.text) } : b));
          const sources = capture.sources();
          if (sources.length) {
            complete.kuloSearchSources = sources;
            if (capture.suggestion) complete.kuloSearchSuggestions = [capture.suggestion];
          }
          if (model.api === "anthropic-messages" && nativeBlocks.some((b) => b.type === "server_tool_use" || b.type === "web_search_tool_result" || arr(b.citations).length > 0)) {
            assertNativeBlocksMatch(nativeBlocks, complete, model);
            complete.kuloNativeContent = compact({
              version: 1 as const, provider: model.provider, api: "anthropic-messages" as const, model: model.id,
              responseId: complete.responseId || undefined, contentHash: nativeContentHash(complete.content), blocks: nativeBlocks,
            });
          }
        }
        return finish(complete);
      }
    } catch (error) {
      const msg = failureMessage(model, error);
      if (options?.signal?.aborted) msg.stopReason = "aborted";
      finish(msg);
    } finally {
      replay?.release();
    }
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
          const webSearch = compatible && Boolean(config.getNativeTools(model.provider, model.id)?.webSearch)
            && !context.messages.some(m => m.role === "system" && (m.sections?.kulo_private_note || m.sections?.kulo_staged_decision));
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
