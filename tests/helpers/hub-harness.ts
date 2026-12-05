import fs from "node:fs";
import path from "node:path";
import {
  createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall,
  type AssistantMessage, type FauxModelDefinition, type FauxProviderState,
  type Model, type Models, type SimpleStreamOptions, type ToolCall,
  type ToolResultMessage, type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  resolveHubConfig, startKuloHubServer,
  type KuloHub, type KuloHubConfigOverrides, type KuloHubInitOptions,
  type KuloHubServer, type KuloHubServerOptions,
} from "@kulo/hub";
import { HUB_TEST_ADMIN_TOKEN } from "./hub-auth.js";
import { openTestHub } from "./secure-hub.js";
import { autoCleanup, useTempDir } from "./temp-env.js";

export type ScriptedRole = "orchestrator" | "worker" | "ambient";
export type ScriptedReply = AssistantMessage | string;
export interface ScriptedCall {
  role: ScriptedRole; index: number; model: Model<string>;
  options: SimpleStreamOptions | undefined; state: FauxProviderState;
}
export type ScriptedFn = (ctx: TranscriptContext, call: ScriptedCall) => ScriptedReply | Promise<ScriptedReply>;
export type ScriptedHandler = ScriptedReply | ScriptedFn | Array<ScriptedReply | ScriptedFn>;
export interface ScriptedHandlers {
  orchestrator?: ScriptedHandler; worker?: ScriptedHandler;
  ambient?: ScriptedHandler; fallback?: ScriptedHandler; respond?: ScriptedFn;
}
export interface ScriptedModelsOptions extends ScriptedHandlers {
  provider?: string; modelId?: string; models?: FauxModelDefinition[];
}
export interface HubApiRequestOptions {
  body?: unknown; binary?: Uint8Array; token?: string | null; headers?: Record<string, string>;
}
export interface HubFixtureOptions extends ScriptedHandlers {
  prefix?: string; provider?: string; modelId?: string; models?: Models;
  scripted?: ScriptedModelsOptions; authToken?: string; enableLocalEnv?: boolean;
  config?: KuloHubConfigOverrides;
  hubInit?: Omit<KuloHubInitOptions, "config" | "models" | "providerId">;
  http?: boolean | KuloHubServerOptions; autoCleanup?: boolean;
}

export function collectContextTools(ctx: TranscriptContext): Set<string> {
  const names = new Set<string>();
  const legacy = (ctx as { tools?: ReadonlyArray<{ name: string }> }).tools;
  if (Array.isArray(legacy)) for (const t of legacy) names.add(t.name);
  for (const m of ctx.messages) {
    if (m.role !== "system") continue;
    for (const t of m.toolsAdded ?? []) names.add(t.name);
    for (const t of m.toolsRemoved ?? []) names.delete(t.name);
  }
  return names;
}

export const isOrchestratorContext = (ctx: TranscriptContext): boolean => collectContextTools(ctx).has("kulo_dispatch");
export const isAmbientContext = (ctx: TranscriptContext): boolean => collectContextTools(ctx).size === 0;
export const isWorkerContext = (ctx: TranscriptContext): boolean => !isOrchestratorContext(ctx) && !isAmbientContext(ctx);

export function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((p) => (p && typeof p === "object" && "text" in p && typeof p.text === "string" ? p.text : "")).join("");
}

export function lastUserText(ctx: TranscriptContext): string {
  for (let i = ctx.messages.length - 1; i >= 0; i -= 1) {
    const m = ctx.messages[i];
    if (m?.role === "user") return contentText(m.content);
  }
  return "";
}

export const allUserText = (ctx: TranscriptContext): string =>
  ctx.messages.filter((m) => m.role === "user").map((m) => contentText(m.content)).join("\n");

export function toolResults(ctx: TranscriptContext, toolName?: string): ToolResultMessage[] {
  let idx = -1;
  for (let i = ctx.messages.length - 1; i >= 0; i -= 1) {
    if (ctx.messages[i]?.role === "user") { idx = i; break; }
  }
  return ctx.messages.slice(idx + 1).filter(
    (m): m is ToolResultMessage => m.role === "toolResult" && (!toolName || m.toolName === toolName),
  );
}

export const allToolResults = (ctx: TranscriptContext, toolName?: string): ToolResultMessage[] =>
  ctx.messages.filter((m): m is ToolResultMessage => m.role === "toolResult" && (!toolName || m.toolName === toolName));

export const toolResultText = (res: ToolResultMessage | undefined): string => (res ? contentText(res.content) : "");

export const textTurn = (text: string, options?: Parameters<typeof fauxAssistantMessage>[1]): AssistantMessage =>
  fauxAssistantMessage([fauxText(text)], options);

export const toolTurn = (name: string, args: Record<string, unknown> = {}, id?: string): AssistantMessage =>
  fauxAssistantMessage([fauxToolCall(name, args as ToolCall["arguments"], id ? { id } : undefined)], { stopReason: "toolUse" });

export const reportTurn = (summary = "Done", extra: Record<string, unknown> = {}): AssistantMessage =>
  toolTurn("kulo_report", { state: "ready", summary, ...extra });

const toMsg = (reply: ScriptedReply): AssistantMessage => (typeof reply === "string" ? textTurn(reply) : reply);

export function createScriptedModels(options: ScriptedModelsOptions = {}) {
  const providerId = options.provider ?? "openai";
  const modelId = options.modelId ?? options.models?.[0]?.id ?? "test-model";
  const faux = fauxProvider({ provider: providerId, models: options.models ?? [{ id: modelId }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const calls: Array<{ role: ScriptedRole; ctx: TranscriptContext; modelId: string }> = [];
  const counts: Record<ScriptedRole, number> = { orchestrator: 0, worker: 0, ambient: 0 };
  let handlers: ScriptedHandlers = { ...options };

  const dispatch = async (
    ctx: TranscriptContext, streamOpts: SimpleStreamOptions | undefined,
    state: FauxProviderState, model: Model<string>,
  ): Promise<AssistantMessage> => {
    if (faux.getPendingResponseCount() < 4) faux.appendResponses([dispatch, dispatch, dispatch, dispatch]);
    const role: ScriptedRole = isOrchestratorContext(ctx)
      ? "orchestrator" : isAmbientContext(ctx) ? "ambient" : "worker";
    const index = counts[role]++;
    calls.push({ role, ctx, modelId: model.id });
    const call: ScriptedCall = { role, index, model, options: streamOpts, state };
    if (handlers.respond) return toMsg(await handlers.respond(ctx, call));
    const h = handlers[role] ?? handlers.fallback;
    if (h === undefined) return textTurn("ok");
    const step = Array.isArray(h) ? h[Math.min(index, Math.max(0, h.length - 1))] : h;
    return step === undefined ? textTurn("ok") : toMsg(typeof step === "function" ? await step(ctx, call) : step);
  };

  faux.setResponses([dispatch, dispatch, dispatch, dispatch, dispatch, dispatch]);
  return {
    models, faux, providerId, modelId, calls,
    setHandlers(next: ScriptedHandlers) {
      handlers = { ...next };
      counts.orchestrator = counts.worker = counts.ambient = 0;
    },
  };
}

export function createHubApiClient(baseUrl: string, defaultToken = HUB_TEST_ADMIN_TOKEN) {
  const request = async <T = unknown>(method: string, pathname: string, opts: HubApiRequestOptions = {}) => {
    const token = opts.token === undefined ? defaultToken : opts.token;
    const headers: Record<string, string> = {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(opts.binary ? { "content-type": "application/octet-stream" }
        : opts.body !== undefined ? { "content-type": "application/json" } : {}),
      ...opts.headers,
    };
    const body = opts.binary ? new Uint8Array(opts.binary)
      : opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
    const response = await fetch(new URL(pathname, baseUrl), { method, headers, body });
    const text = await response.text();
    let data: unknown = undefined;
    if (text) { try { data = JSON.parse(text); } catch { data = text; } }
    return { status: response.status, ok: response.ok, headers: response.headers, data: data as T, text, response };
  };
  type Opts = Omit<HubApiRequestOptions, "body">;
  return {
    request,
    get: <T = unknown>(p: string, o?: Opts) => request<T>("GET", p, o),
    post: <T = unknown>(p: string, body?: unknown, o?: Opts) => request<T>("POST", p, { ...o, body }),
    put: <T = unknown>(p: string, body?: unknown, o?: Opts) => request<T>("PUT", p, { ...o, body }),
    patch: <T = unknown>(p: string, body?: unknown, o?: Opts) => request<T>("PATCH", p, { ...o, body }),
    del: <T = unknown>(p: string, body?: unknown, o?: Opts) => request<T>("DELETE", p, { ...o, body }),
  };
}

export async function createHubFixture(options: HubFixtureOptions = {}) {
  const dir = useTempDir(options.prefix ?? "kulo-hub-", { autoCleanup: options.autoCleanup });
  const stateDir = options.config?.stateDir ?? path.join(dir, "state");
  const identityDir = options.config?.identityDir ?? path.join(dir, "identity");
  const localEnvRoot = options.config?.localEnvRoot ?? path.join(dir, "workspace");
  fs.mkdirSync(localEnvRoot, { recursive: true });

  const scripted = options.models ? undefined : createScriptedModels({
    provider: options.provider, modelId: options.modelId,
    orchestrator: options.orchestrator, worker: options.worker,
    ambient: options.ambient, fallback: options.fallback, respond: options.respond,
    ...options.scripted,
  });
  const models = options.models ?? scripted!.models;
  const providerId = options.provider ?? scripted?.providerId ?? "openai";
  const modelId = options.modelId ?? scripted?.modelId ?? "test-model";
  const authToken = options.authToken ?? options.config?.authToken ?? HUB_TEST_ADMIN_TOKEN;
  const enableLocalEnv =
    options.enableLocalEnv ?? options.config?.enableLocalEnv ?? Boolean(options.worker || options.scripted?.worker);

  const hub: KuloHub = await openTestHub({
    ...options.hubInit, models, providerId,
    config: {
      host: "127.0.0.1", authToken, envTokens: {}, watchdogMinutes: 0,
      ...options.config, stateDir, identityDir, localEnvRoot, enableLocalEnv,
      memory: { ...resolveHubConfig({ stateDir }).memory, enabled: false, ...options.config?.memory },
      model: {
        baseUrl: "http://127.0.0.1/v1", apiMode: "openai-completions",
        defaultProvider: providerId, defaultModel: modelId, thinkingLevel: "off",
        ...options.config?.model,
      },
    },
  });

  let server: KuloHubServer | undefined;
  let api: HubApiClient | undefined;
  const close = autoCleanup(async () => {
    try { await server?.close(); } finally { await hub.close(); }
  }, options.autoCleanup !== false);

  const startHttpServer = async (serverOpts: KuloHubServerOptions = {}) => {
    if (!server) {
      server = await startKuloHubServer(hub, {
        host: "127.0.0.1", port: 0, enableMcpAppSandboxProxy: false, ...serverOpts,
      });
      api = createHubApiClient(server.url, authToken);
    }
    return { server, api: api! };
  };
  if (options.http) await startHttpServer(typeof options.http === "object" ? options.http : {});

  return {
    dir, stateDir, identityDir, localEnvRoot, hub, models, scripted,
    get server() { return server; },
    get api() { return api; },
    startHttpServer,
    close,
  };
}

export type ScriptedModelsHandle = ReturnType<typeof createScriptedModels>;
export type HubApiClient = ReturnType<typeof createHubApiClient>;
export type HubFixture = Awaited<ReturnType<typeof createHubFixture>>;
