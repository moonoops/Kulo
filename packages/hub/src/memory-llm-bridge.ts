import fs from "node:fs";
import path from "node:path";
import type http from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { Api, AssistantMessage, Context, ImageContent, Message, Model, Models, TextContent } from "@earendil-works/pi-ai";
import { writeJsonFileAtomic } from "./core/json-store.js";
import { compact, isRecord, readNonEmptyString } from "./core/validation.js";
import {
  ZERO_TOOL_THINKING_HEADROOM_TOKENS, isGoogleThinkingApi,
  resolveZeroToolThinkingLevel, suppressGoogleThoughtSummaries,
} from "./zero-tool-thinking.js";

export const MEMORY_LLM_BRIDGE_OWNER = "kulo-memory-llm-bridge-v1";
export const MEMORY_LLM_BRIDGE_FILENAME = "memory-llm-bridge.json";
export const MEMORY_LLM_BRIDGE_PATH = "/api/internal/memory-llm/call";

const LOOPBACK_ADDRS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const ANTHROPIC_STRIP_KEYS = new Set(["maxItems", "minLength", "maxLength"]);
const SCHEMA_MAP_KEYS = new Set(["$defs", "definitions", "properties", "patternProperties"]);
const ALLOWED_REQ_KEYS = new Set(["providerId", "modelId", "messages", "responseSchema", "maxCompletionTokens", "temperature", "scope"]);
const NATIVE_SCHEMA_APIS = new Set<Api>([
  "google-vertex", "google-generative-ai", "openai-completions",
  "openai-responses", "openai-codex-responses", "azure-openai-responses", "anthropic-messages",
]);
const ZERO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

export interface MemoryLlmBridgeErrorBody {
  code:
    | "bridge_unauthorized" | "invalid_request" | "model_not_found" | "auth"
    | "content_policy" | "output_too_long" | "rate_limit" | "upstream_error";
  message: string; retryable: boolean; retryAfterSeconds?: number;
}
export class MemoryLlmBridgeError extends Error {
  constructor(readonly status: number, readonly body: MemoryLlmBridgeErrorBody) { super(body.message); this.name = "MemoryLlmBridgeError"; }
}
export interface MemoryLlmBridgeResponse {
  text: string; stopReason: string;
  usage: { inputTokens: number; outputTokens: number; cachedTokens: number; thoughtsTokens: number; totalTokens: number };
  provider: string; model: string;
}
interface BridgeMessage { role: "system" | "user" | "assistant"; content: string | Array<TextContent | ImageContent> }
interface BridgeRequest {
  providerId: string; modelId: string; messages: BridgeMessage[];
  responseSchema?: { name: string; schema: Record<string, unknown>; strict: boolean };
  maxCompletionTokens?: number; temperature?: number; scope?: string;
}

function badRequest(message: string): never {
  throw new MemoryLlmBridgeError(400, { code: "invalid_request", message, retryable: false });
}

function stripAnthropicKeywords(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(stripAnthropicKeywords);
  if (!isRecord(node)) return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node)) {
    if (ANTHROPIC_STRIP_KEYS.has(k) || (k === "minItems" && v !== 0 && v !== 1)) continue;
    out[k] = SCHEMA_MAP_KEYS.has(k) && isRecord(v)
      ? Object.fromEntries(Object.entries(v).map(([ck, cv]) => [ck, stripAnthropicKeywords(cv)]))
      : stripAnthropicKeywords(v);
  }
  return out;
}

function normalizeContent(raw: unknown): string | Array<TextContent | ImageContent> {
  if (typeof raw === "string") return raw;
  if (!Array.isArray(raw)) return String(raw ?? "");
  const parts: Array<TextContent | ImageContent> = [];
  for (const item of raw) {
    if (!isRecord(item)) { parts.push({ type: "text", text: String(item ?? "") }); continue; }
    if (item.type === "text" && typeof item.text === "string") parts.push({ type: "text", text: item.text });
    else if (item.type === "image_url") {
      const url = typeof item.image_url === "string" ? item.image_url : isRecord(item.image_url) && typeof item.image_url.url === "string" ? item.image_url.url : "";
      const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/.exec(url.trim());
      if (m) parts.push({ type: "image", mimeType: m[1]!, data: m[2]! });
    } else if (item.type === "image" && typeof item.mimeType === "string" && typeof item.data === "string") {
      parts.push({ type: "image", mimeType: item.mimeType, data: item.data });
    }
  }
  return parts.length ? parts : "";
}

const asPlainText = (c: string | Array<TextContent | ImageContent>): string =>
  typeof c === "string" ? c : c.filter((p): p is TextContent => p.type === "text").map((p) => p.text).join("\n");

function validateRequest(raw: unknown): BridgeRequest {
  if (!isRecord(raw) || Object.keys(raw).some((k) => !ALLOWED_REQ_KEYS.has(k))) badRequest("请求体格式无效或包含不支持的字段。");
  const providerId = readNonEmptyString(raw.providerId, 160), modelId = readNonEmptyString(raw.modelId, 240);
  if (!providerId || /[\x00-\x1f\x7f]/.test(providerId) || !modelId || /[\x00-\x1f\x7f]/.test(modelId)) badRequest("模型标识无效。");
  if (!Array.isArray(raw.messages) || !raw.messages.length || raw.messages.length > 200) badRequest("消息列表无效。");
  const messages: BridgeMessage[] = raw.messages.map((e) => {
    if (!isRecord(e)) badRequest("消息条目无效。");
    return {
      role: e.role === "system" || e.role === "developer" ? "system" : e.role === "assistant" ? "assistant" : "user",
      content: normalizeContent(e.content),
    };
  });
  let responseSchema: BridgeRequest["responseSchema"];
  if (raw.responseSchema !== undefined && raw.responseSchema !== null) {
    if (!isRecord(raw.responseSchema) || !isRecord(raw.responseSchema.schema)) badRequest("responseSchema 无效。");
    const name = (readNonEmptyString(raw.responseSchema.name) ?? "response").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "response";
    responseSchema = { name, schema: raw.responseSchema.schema, strict: Boolean(raw.responseSchema.strict) };
  }
  const num = (v: unknown, min: number, max: number, label: string, trunc = false): number | undefined => {
    if (v === undefined || v === null) return undefined;
    if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) badRequest(`${label} 无效。`);
    return trunc ? Math.trunc(v) : v;
  };
  return compact({
    providerId, modelId, messages, responseSchema,
    maxCompletionTokens: num(raw.maxCompletionTokens, 1, 131_072, "maxCompletionTokens", true),
    temperature: num(raw.temperature, 0, 2, "temperature"),
    scope: typeof raw.scope === "string" ? raw.scope.slice(0, 64) : undefined,
  });
}

function buildContext(model: Model<Api>, messages: BridgeMessage[], schemaSuffix?: string): Context {
  const sys: string[] = [], conv: Message[] = [], now = Date.now();
  for (const m of messages) {
    if (m.role === "system") { const t = asPlainText(m.content).trim(); if (t) sys.push(t); }
    else if (m.role === "assistant") {
      conv.push({
        role: "assistant", content: [{ type: "text", text: asPlainText(m.content) }],
        api: model.api, provider: model.provider, model: model.id, usage: ZERO_USAGE, stopReason: "stop", timestamp: now,
      });
    } else conv.push({ role: "user", content: m.content, timestamp: now });
  }
  if (schemaSuffix) sys.push(schemaSuffix);
  if (!conv.length) conv.push({ role: "user", content: "Respond according to the instructions.", timestamp: now });
  return compact({ systemPrompt: sys.join("\n\n").trim() || undefined, messages: conv });
}

function injectNativeSchema(api: Api, payload: unknown, schema: { name: string; schema: Record<string, unknown>; strict: boolean }): unknown {
  if (!isRecord(payload)) return payload;
  const merge = (k: string, extra: Record<string, unknown>) => ({ ...payload, [k]: { ...(isRecord(payload[k]) ? payload[k] : {}), ...extra } });
  if (api === "google-vertex" || api === "google-generative-ai") return merge("config", { responseMimeType: "application/json", responseJsonSchema: schema.schema });
  if (api === "openai-completions") return { ...payload, response_format: { type: "json_schema", json_schema: schema } };
  if (api === "anthropic-messages") return merge("output_config", { format: { type: "json_schema", schema: stripAnthropicKeywords(schema.schema) } });
  return merge("text", { format: { type: "json_schema", ...schema } });
}

const ERROR_RULES: ReadonlyArray<readonly [RegExp, number, MemoryLlmBridgeErrorBody["code"], boolean]> = [
  [/(?:\b401\b|\b403\b|unauthorized|invalid[_\s-]*api[_\s-]*key|authentication|permission[_\s-]*denied|api key not valid|unauthenticated)/i, 403, "auth", false],
  [/(?:content[_\s-]*filter|content[_\s-]*policy|safety|blocked|refusal|prohibited)/i, 400, "content_policy", false],
  [/(?:\b429\b|rate[_\s-]*limit|quota|resource[_\s-]*exhausted|too many requests)/i, 429, "rate_limit", true],
];

function classifyProviderError(message: string): MemoryLlmBridgeError {
  for (const [re, status, code, retryable] of ERROR_RULES) {
    if (!re.test(message)) continue;
    const retryAfter = code === "rate_limit" ? /retry[^\d]{0,16}(\d+(?:\.\d+)?)\s*s/i.exec(message)?.[1] : undefined;
    return new MemoryLlmBridgeError(status, compact({
      code, message, retryable, retryAfterSeconds: retryAfter && Number.isFinite(Number(retryAfter)) ? Number(retryAfter) : undefined,
    }));
  }
  const retryable = /(?:\b5\d\d\b|timeout|timed out|overloaded|temporar|unavailable|econnreset|socket|fetch failed|network)/i.test(message);
  return new MemoryLlmBridgeError(retryable ? 502 : 400, { code: "upstream_error", message, retryable });
}

const looksLikeSchemaRejection = (msg: string): boolean =>
  !/(?:\b401\b|\b403\b|\b429\b|unauthorized|authentication|rate[_\s-]*limit|quota|content[_\s-]*policy)/i.test(msg)
  && /(?:\b400\b|bad request|schema|response_format|responsejsonschema|response_json_schema|output_config|text\.format|structured|additionalproperties|unsupported|invalid argument|invalid_request_error)/i.test(msg);

export interface MemoryLlmBridgeOptions { stateDir: string; models: Models; redact?: (value: string) => string }

export class MemoryLlmBridge {
  readonly descriptorPath: string;
  readonly #models: Models;
  readonly #redact: (value: string) => string;
  #token = randomBytes(32).toString("hex");
  #published = false;

  constructor(options: MemoryLlmBridgeOptions) {
    this.descriptorPath = path.join(path.resolve(options.stateDir), MEMORY_LLM_BRIDGE_FILENAME);
    this.#models = options.models;
    this.#redact = options.redact ?? ((v) => v);
  }
  get published(): boolean { return this.#published; }

  publish(port: number): () => void {
    const token = randomBytes(32).toString("hex");
    this.#token = token;
    if (fs.lstatSync(this.descriptorPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error("Memory LLM bridge descriptor cannot be a symlink.");
    }
    writeJsonFileAtomic(this.descriptorPath, {
      owner: MEMORY_LLM_BRIDGE_OWNER, url: `http://127.0.0.1:${port}${MEMORY_LLM_BRIDGE_PATH}`, token, pid: process.pid,
    }, { mode: 0o600, fsync: false });
    fs.chmodSync(this.descriptorPath, 0o600);
    this.#published = true;

    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      if (this.#token === token) this.#published = false;
      try {
        const st = fs.lstatSync(this.descriptorPath);
        if (st.isFile() && !st.isSymbolicLink() && (JSON.parse(fs.readFileSync(this.descriptorPath, "utf8")) as { token?: string }).token === token) {
          fs.unlinkSync(this.descriptorPath);
        }
      } catch { /* already removed */ }
    };
  }

  authenticate(req: http.IncomingMessage): boolean {
    if (!this.#published || !LOOPBACK_ADDRS.has(req.socket.remoteAddress ?? "")) return false;
    if (req.headers["x-kulo-connector"] !== undefined || req.headers["x-moco-connector"] !== undefined) return false;
    const tok = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
    if (!tok || tok.length > 512) return false;
    const supplied = Buffer.from(tok), expected = Buffer.from(this.#token);
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  }

  async handleCall(rawBody: unknown, signal?: AbortSignal): Promise<MemoryLlmBridgeResponse> {
    const req = validateRequest(rawBody), model = this.#models.getModel(req.providerId, req.modelId);
    if (!model) {
      throw new MemoryLlmBridgeError(404, { code: "model_not_found", message: `模型 ${req.providerId}/${req.modelId} 未在 Kulo 中配置或不可用。`, retryable: false });
    }
    const minThinking = resolveZeroToolThinkingLevel(model, this.#models);
    const headroom = minThinking !== "off" ? ZERO_TOOL_THINKING_HEADROOM_TOKENS : 0;
    const isGoogle = isGoogleThinkingApi(model.api);
    const invoke = (useNative: boolean): Promise<AssistantMessage> => {
      const suffix = req.responseSchema && !useNative
        ? `You must respond ONLY with valid JSON matching this schema (no markdown code fences or extra text):\n${JSON.stringify(req.responseSchema.schema, null, 2)}`
        : undefined;
      const maxTokens = req.maxCompletionTokens !== undefined
        ? Math.min(req.maxCompletionTokens + headroom, model.maxTokens || (req.maxCompletionTokens + headroom)) : undefined;
      return this.#models.completeSimple(model, buildContext(model, req.messages, suffix), compact({
        maxTokens, temperature: req.temperature, reasoning: minThinking !== "off" ? minThinking : undefined,
        signal, cacheRetention: "none" as const,
        onPayload: (req.responseSchema && useNative) || isGoogle
          ? (p: unknown) => {
              const next = req.responseSchema && useNative ? injectNativeSchema(model.api, p, req.responseSchema) : p;
              return isGoogle ? suppressGoogleThoughtSummaries(model.api, next) : next;
            }
          : undefined,
      }));
    };

    const tryNative = Boolean(req.responseSchema && NATIVE_SCHEMA_APIS.has(model.api));
    let assistant: AssistantMessage;
    try {
      assistant = await invoke(tryNative);
      if (assistant.stopReason === "error" && tryNative && looksLikeSchemaRejection(assistant.errorMessage ?? "")) assistant = await invoke(false);
    } catch (err) {
      const msg = this.#redact(err instanceof Error ? err.message : String(err));
      if (!tryNative || !looksLikeSchemaRejection(msg)) throw classifyProviderError(msg);
      try { assistant = await invoke(false); }
      catch (e2) { throw classifyProviderError(this.#redact(e2 instanceof Error ? e2.message : String(e2))); }
    }
    if (assistant.stopReason === "error" || assistant.stopReason === "aborted") {
      throw classifyProviderError(this.#redact(assistant.errorMessage || `Model call failed (${assistant.stopReason})`));
    }
    const inputTokens = assistant.usage?.input ?? 0, outputTokens = assistant.usage?.output ?? 0;
    return {
      text: assistant.content.filter((b): b is TextContent => b.type === "text").map((b) => b.text).join(""),
      stopReason: assistant.stopReason,
      usage: {
        inputTokens, outputTokens, cachedTokens: assistant.usage?.cacheRead ?? 0,
        thoughtsTokens: assistant.usage?.reasoning ?? 0, totalTokens: assistant.usage?.totalTokens ?? (inputTokens + outputTokens),
      },
      provider: req.providerId, model: req.modelId,
    };
  }
}
