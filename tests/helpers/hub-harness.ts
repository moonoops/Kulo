import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { createOpenAIModelEntry } from "../../packages/hub/src/models.js";
import type { CapturedRequest } from "./prefix-comparator.js";
import fs from "node:fs";
import path from "node:path";
import { vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createModels, createProvider, type Provider, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall,
  type AssistantMessage, type FauxModelDefinition, type FauxProviderState,
  type Model, type Models, type SimpleStreamOptions, type ToolCall,
  type ToolResultMessage, type TranscriptContext,
} from "@earendil-works/pi-ai";
import { startKuloHubServer, type KuloHub, type KuloHubServer } from "@kulo/hub";
import type { KuloHubConfigOverrides } from "../../packages/hub/src/config.js";
import type { KuloHubInitOptions } from "../../packages/hub/src/hub.js";
import type { KuloHubServerOptions } from "../../packages/hub/src/server.js";
import { KuloStateDoc } from "../../packages/hub/src/state.js";
import type { ExecutionTrustMode, TicketCardView } from "@kulo/protocol";
import { HUB_TEST_ADMIN_TOKEN } from "./hub-auth.js";
import { openTestHub } from "./secure-hub.js";
import { routeSettingsTitleRequests } from "./settings-title-provider.js";
import { autoCleanup, useTempDir, waitFor } from "./temp-env.js";

export type ScriptedRole = "orchestrator" | "worker" | "ambient";
export type ScriptedReply = AssistantMessage | string;
export interface ScriptedCall {
  role: ScriptedRole;
  index: number;
  model: Model<string>;
  options: SimpleStreamOptions | undefined;
  state: FauxProviderState;
}
export type ScriptedFn = (ctx: TranscriptContext, call: ScriptedCall) => ScriptedReply | Promise<ScriptedReply>;
export type ScriptedHandler = ScriptedReply | ScriptedFn | Array<ScriptedReply | ScriptedFn>;
export interface ScriptedHandlers {
  orchestrator?: ScriptedHandler;
  worker?: ScriptedHandler;
  ambient?: ScriptedHandler;
  fallback?: ScriptedHandler;
  respond?: ScriptedFn;
}
export interface ScriptedModelsOptions extends ScriptedHandlers {
  provider?: string;
  modelId?: string;
  models?: FauxModelDefinition[];
  withTitleRouter?: boolean;
}
export interface HubApiRequestOptions {
  body?: unknown;
  binary?: Uint8Array;
  token?: string | null;
  headers?: Record<string, string>;
}
export interface HubFixtureOptions extends ScriptedHandlers {
  prefix?: string;
  provider?: string;
  modelId?: string;
  models?: Models;
  scripted?: ScriptedModelsOptions;
  withTitleRouter?: boolean;
  authToken?: string;
  enableLocalEnv?: boolean;
  /** Opt in only for tests that expect immediate delivery regardless of the host clock. */
  quietHours?: false;
  config?: KuloHubConfigOverrides;
  hubInit?: Omit<KuloHubInitOptions, "config" | "models" | "providerId">;
  http?: boolean | KuloHubServerOptions;
  autoCleanup?: boolean;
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

export const isOrchestratorContext = (ctx: TranscriptContext): boolean =>
  collectContextTools(ctx).has("kulo_dispatch");
export const isAmbientContext = (ctx: TranscriptContext): boolean =>
  collectContextTools(ctx).size === 0;
export const isWorkerContext = (ctx: TranscriptContext): boolean =>
  !isOrchestratorContext(ctx) && !isAmbientContext(ctx);

export function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((p) => (p && typeof p === "object" && "text" in p && typeof p.text === "string" ? p.text : ""))
    .join("");
}

export function extractSystemText(ctx: TranscriptContext): string {
  const head = "systemPrompt" in ctx && typeof ctx.systemPrompt === "string" ? ctx.systemPrompt : "";
  const rest = ctx.messages
    .filter((m) => m.role === "system")
    .flatMap((m) => {
      const text = "content" in m
        ? (typeof m.content === "string" ? m.content : JSON.stringify(m.content))
        : "";
      const sections = "sections" in m && m.sections && typeof m.sections === "object"
        ? Object.values(m.sections).filter((v): v is string => typeof v === "string")
        : [];
      return [text, ...sections];
    });
  return [head, ...rest].join("\n");
}

export function extractSkillCatalog(ctx: TranscriptContext): string {
  const entries = ctx.messages.flatMap((m) =>
    m.role === "system" && m.sections?.kulo_skills ? [m.sections.kulo_skills] : [],
  );
  return entries.at(-1) ?? "";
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
    if (ctx.messages[i]?.role === "user") {
      idx = i;
      break;
    }
  }
  return ctx.messages.slice(idx + 1).filter(
    (m): m is ToolResultMessage => m.role === "toolResult" && (!toolName || m.toolName === toolName),
  );
}

export const allToolResults = (ctx: TranscriptContext, toolName?: string): ToolResultMessage[] =>
  ctx.messages.filter(
    (m): m is ToolResultMessage => m.role === "toolResult" && (!toolName || m.toolName === toolName),
  );

export const toolResultText = (res: ToolResultMessage | undefined): string =>
  (res ? contentText(res.content) : "");

export const allToolResultsText = (ctx: TranscriptContext, toolName?: string): string =>
  allToolResults(ctx, toolName).map((m) => JSON.stringify(m.content)).join("\n");

export const textTurn = (text: string, options?: Parameters<typeof fauxAssistantMessage>[1]): AssistantMessage =>
  fauxAssistantMessage([fauxText(text)], options);

export const toolTurn = (name: string, args: Record<string, unknown> = {}, id?: string): AssistantMessage =>
  fauxAssistantMessage(
    [fauxToolCall(name, args as ToolCall["arguments"], id ? { id } : undefined)],
    { stopReason: "toolUse" },
  );

export const reportTurn = (summary = "Done", extra: Record<string, unknown> = {}): AssistantMessage =>
  toolTurn("kulo_report", { state: "ready", summary, ...extra });

const toMsg = (reply: ScriptedReply): AssistantMessage =>
  (typeof reply === "string" ? textTurn(reply) : reply);

export function createScriptedModels(options: ScriptedModelsOptions = {}) {
  const providerId = options.provider ?? "openai";
  const modelId = options.modelId ?? options.models?.[0]?.id ?? "test-model";
  const faux = fauxProvider({ provider: providerId, models: options.models ?? [{ id: modelId }] });
  const models = createModels();
  models.setProvider(options.withTitleRouter ? routeSettingsTitleRequests(faux) : faux.provider);
  const calls: Array<{ role: ScriptedRole; ctx: TranscriptContext; modelId: string }> = [];
  const counts: Record<ScriptedRole, number> = { orchestrator: 0, worker: 0, ambient: 0 };
  let handlers: ScriptedHandlers = { ...options };

  const dispatch = async (
    ctx: TranscriptContext,
    streamOpts: SimpleStreamOptions | undefined,
    state: FauxProviderState,
    model: Model<string>,
  ): Promise<AssistantMessage> => {
    if (faux.getPendingResponseCount() < 4) {
      faux.appendResponses([dispatch, dispatch, dispatch, dispatch]);
    }
    const role: ScriptedRole = isOrchestratorContext(ctx)
      ? "orchestrator"
      : isAmbientContext(ctx) ? "ambient" : "worker";
    const index = counts[role]++;
    calls.push({ role, ctx, modelId: model.id });
    const call: ScriptedCall = { role, index, model, options: streamOpts, state };
    if (handlers.respond) return toMsg(await handlers.respond(ctx, call));
    const h = handlers[role] ?? handlers.fallback;
    if (h === undefined) return textTurn("ok");
    const step = Array.isArray(h) ? h[Math.min(index, Math.max(0, h.length - 1))] : h;
    if (step === undefined) return textTurn("ok");
    return toMsg(typeof step === "function" ? await step(ctx, call) : step);
  };

  faux.setResponses([dispatch, dispatch, dispatch, dispatch, dispatch, dispatch]);
  return {
    models,
    faux,
    providerId,
    modelId,
    calls,
    setHandlers(next: ScriptedHandlers) {
      handlers = { ...next };
      counts.orchestrator = counts.worker = counts.ambient = 0;
    },
  };
}

export function createHubApiClient(baseUrl: string, defaultToken = HUB_TEST_ADMIN_TOKEN) {
  const request = async <T = unknown>(method: string, pathname: string, opts: HubApiRequestOptions = {}) => {
    const token = opts.token === undefined ? defaultToken : opts.token;
    const contentHeader: Record<string, string> = opts.binary
      ? { "content-type": "application/octet-stream" }
      : opts.body !== undefined ? { "content-type": "application/json" } : {};
    const headers: Record<string, string> = {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...contentHeader,
      ...opts.headers,
    };
    const body = opts.binary
      ? new Uint8Array(opts.binary)
      : opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
    const response = await fetch(new URL(pathname, baseUrl), { method, headers, body });
    const text = await response.text();
    let data: unknown = undefined;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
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

export async function disableQuietHours(hub: KuloHub) {
  const { quietHours } = await hub.assistantWatchRules.list();
  if (!quietHours) throw new Error("Missing effective quiet hours in test Hub");
  if (quietHours.enabled) await hub.assistantWatchRules.setQuietHours({ ...quietHours, enabled: false });
}

export async function createHubFixture(options: HubFixtureOptions = {}) {
  const dir = useTempDir(options.prefix ?? "kulo-hub-", { autoCleanup: options.autoCleanup });
  const stateDir = options.config?.stateDir ?? path.join(dir, "state");
  const identityDir = options.config?.identityDir ?? path.join(dir, "identity");
  const localEnvRoot = options.config?.localEnvRoot ?? path.join(dir, "workspace");
  fs.mkdirSync(localEnvRoot, { recursive: true });

  const scripted = options.models ? undefined : createScriptedModels({
    provider: options.provider,
    modelId: options.modelId,
    withTitleRouter: options.withTitleRouter,
    orchestrator: options.orchestrator,
    worker: options.worker,
    ambient: options.ambient,
    fallback: options.fallback,
    respond: options.respond,
    ...options.scripted,
  });
  const models = options.models ?? scripted!.models;
  const providerId = options.provider ?? scripted?.providerId ?? "openai";
  const modelId = options.modelId ?? scripted?.modelId ?? "test-model";
  const authToken = options.authToken ?? options.config?.authToken ?? HUB_TEST_ADMIN_TOKEN;
  const enableLocalEnv =
    options.enableLocalEnv ?? options.config?.enableLocalEnv ?? Boolean(options.worker || options.scripted?.worker);

  const hub: KuloHub = await openTestHub({
    ...options.hubInit,
    models,
    providerId,
    config: {
      host: "127.0.0.1",
      authToken,
      envTokens: {},
      watchdogMinutes: 0,
      ...options.config,
      stateDir,
      identityDir,
      localEnvRoot,
      enableLocalEnv,
      model: {
        baseUrl: "http://127.0.0.1/v1",
        apiMode: "openai-completions",
        defaultProvider: providerId,
        defaultModel: modelId,
        thinkingLevel: "off",
        ...options.config?.model,
      },
    },
  });

  let server: KuloHubServer | undefined;
  let api: HubApiClient | undefined;
  const close = autoCleanup(async () => {
    try {
      await server?.close();
    } finally {
      await hub.close();
    }
  }, options.autoCleanup !== false);

  const startHttpServer = async (serverOpts: KuloHubServerOptions = {}) => {
    if (!server) {
      server = await startKuloHubServer(hub, {
        host: "127.0.0.1",
        port: 0,
        enableMcpAppSandboxProxy: false,
        ...serverOpts,
      });
      api = createHubApiClient(server.url, authToken);
    }
    return { server, api: api! };
  };
  if (options.quietHours === false) await disableQuietHours(hub);
  if (options.http) await startHttpServer(typeof options.http === "object" ? options.http : {});

  return {
    dir,
    stateDir,
    identityDir,
    localEnvRoot,
    hub,
    models,
    scripted,
    get server() {
      return server;
    },
    get api() {
      return api;
    },
    startHttpServer,
    close,
  };
}

/** Select the scripted model explicitly for tests that exercise background work. */
export async function configureFauxBackground(hub: KuloHub, providerId = "openai", modelId = "test-model") {
  const orig = hub._rt.models.checkAuth.bind(hub._rt.models);
  vi.spyOn(hub._rt.models, "checkAuth").mockImplementation(async (id) =>
    id === providerId ? { type: "oauth" as const } : orig(id));
  return hub.ambientModel.configure({ mode: "kulo-provider", providerId, modelId });
}

export async function sendAndWait(
  hub: KuloHub,
  text: string,
  opts?: Parameters<KuloHub["sendUserMessage"]>[1],
) {
  return (await hub.sendUserMessage(text, opts)).wait(BACKGROUND_CONTEXT);
}

export function waitForTicketStatus(
  hub: KuloHub,
  ticketId: string,
  status: TicketCardView["status"] = "ready",
  opts: { timeoutMs?: number; runEpoch?: number; requireClean?: boolean } = {},
) {
  return waitFor(async () => {
    const snap = await hub.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT);
    const ticket = snap?.tickets[ticketId];
    if (!ticket || ticket.status !== status) return false;
    if (opts.runEpoch !== undefined && ticket.runEpoch !== opts.runEpoch) return false;
    if (opts.requireClean && ticket.cleanupPending) return false;
    return ticket;
  }, opts.timeoutMs ?? 15_000);
}

export function waitForTopicSettled(
  hub: KuloHub,
  topicId = "root",
  pred: (view: Awaited<ReturnType<KuloHub["getTopicView"]>>) => boolean = (v) =>
    v.messages.some((m) => m.role === "assistant"),
  timeoutMs = 15_000,
) {
  return waitFor(async () => {
    const view = await hub.getTopicView(topicId);
    return !view.live.busy && pred(view) ? view : false;
  }, timeoutMs);
}

export async function setExecutionTrustMode(
  hub: KuloHub,
  mode: ExecutionTrustMode,
  opts: { allowCoderSubagents?: boolean } = {},
): Promise<void> {
  const settings = hub.getSettingsView();
  await hub.updateSettingsBlock(
    "executor",
    settings.blocks.executor.revision,
    { ...settings.blocks.executor.value, executionTrustMode: mode },
    BACKGROUND_CONTEXT,
  );
  if (opts.allowCoderSubagents) {
    await hub.updateSettingsBlock(
      "roles",
      settings.blocks.roles.revision,
      { ...settings.blocks.roles.value, coder: { ...settings.blocks.roles.value.coder!, allowSubagents: true } },
      BACKGROUND_CONTEXT,
    );
  }
}

export async function createProjectAndDispatch(
  hub: KuloHub,
  projectDir: string,
  opts: { tag?: string; memberId: string; deviceId?: string; goal?: string; scope?: string },
) {
  fs.mkdirSync(projectDir, { recursive: true });
  const tag = opts.tag ?? "task";
  const project = await hub.projects.create({
    commandId: `p-${tag}`,
    name: `Proj-${tag}`,
    deviceId: opts.deviceId ?? "local",
    workspaceDir: projectDir,
  });
  const card = await hub.dispatchTicket({
    commandId: `t-${tag}`,
    title: `Ticket ${tag}`,
    goal: opts.goal ?? `Goal ${tag}`,
    scope: opts.scope ?? "proj",
    memberId: opts.memberId,
    projectId: project.id,
  });
  return { projectDir, project, card };
}

export async function seedKuloTicket(
  hub: KuloHub,
  envId: string,
  id = "T-SHARED",
  extra: Record<string, unknown> = {},
): Promise<void> {
  await hub.harness.commit(async (tx) => {
    const doc = await tx.doc(KuloStateDoc);
    doc.tickets[id] = {
      id,
      commandId: `seed-${id}`,
      title: "共享任务",
      goal: "verify",
      scope: "test",
      role: "coder",
      status: "blocked",
      envId,
      workspaceDir: "/test/workspace",
      workerConversationId: Number(hub.rootConversation.id),
      runEpoch: 1,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      ...extra,
    } as never;
  }, BACKGROUND_CONTEXT);
}

export type ScriptedModelsHandle = ReturnType<typeof createScriptedModels>;
export type HubApiClient = ReturnType<typeof createHubApiClient>;
export type HubFixture = Awaited<ReturnType<typeof createHubFixture>>;

export function respond(id: number, tool?: string, reasoning?: object, args?: Record<string, unknown>) {
  const text = "Done " + id;
  const item = tool
    ? { type: "function_call", id: "fc_" + id, call_id: "call_" + id, name: tool,
        arguments: JSON.stringify(args ?? (tool === "web_search" ? { query: "fixture" } : {})) }
    : { type: "message", id: "msg_" + id, role: "assistant", content: [{ type: "output_text", text }] };
  const response = { id: "resp_" + id, status: "completed", output: reasoning ? [reasoning, item] : [item],
    usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } };
  const events = [
    { type: "response.created", response: { id: response.id } },
    ...response.output.flatMap((part, output_index) => [
      { type: "response.output_item.added", output_index, item: part },
      ...(part === item && !tool ? [{ type: "response.output_text.delta", output_index, delta: text }] : []),
      { type: "response.output_item.done", output_index, item: part },
    ]),
    { type: "response.completed", response },
  ];
  return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "Content-Type": "text/event-stream" } });
}

export async function transportFixture(
  reply: (index: number) => Response,
  beforePayload?: (payload: unknown) => Promise<void>,
) {
  const model = createOpenAIModelEntry("fixture", "https://fixture.invalid/v1", "openai-responses", "api-fixture");
  const models = createModels();
  const provider: Provider = createProvider({
    id: model.provider, models: [model], api: openAIResponsesApi(),
    auth: { apiKey: { name: "fixture", resolve: async () => ({ auth: { apiKey: "fixture" } }) } },
  });
  const captures: CapturedRequest[] = [];
  const transport: typeof fetch = async (_url, init) => {
    const requestJson = String(init?.body);
    captures.push({ providerId: model.provider, apiId: model.api, requestJson });
    return reply(captures.length);
  };
  models.setProvider({
    ...provider,
    streamSimple(m, c, opts) {
      return provider.streamSimple(m, c, {
        ...opts, fetch: transport,
        onPayload: async (payload, selected) => {
          await beforePayload?.(payload);
          return opts?.onPayload?.(payload, selected);
        },
      });
    },
  });
  const options = { models, modelId: model.id, provider: model.provider };
  const { hub, close, stateDir, identityDir, localEnvRoot } = await createHubFixture(options);
  const reopen = async () => {
    await close();
    return (await createHubFixture({ ...options, config: { stateDir, identityDir, localEnvRoot } })).hub;
  };
  return { hub, model, captures, reopen };
}
