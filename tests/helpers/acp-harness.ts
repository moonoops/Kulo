import path from "node:path";
import { vi } from "vitest";
import { ExternalAgentService, type ExternalAgentServiceOptions } from "../../packages/env/src/external-agents.js";
import { ProjectDirectoryRegistry } from "../../packages/env/src/project-directories.js";
import type { KuloHub } from "@kulo/hub";
import type { ExternalAgentRequest } from "@kulo/protocol";
import { saveClientMember } from "./fixture-member.js";
import { createHubFixture } from "./hub-harness.js";
import { makeExecutable, registerCleanup, useTempDir, writeTree } from "./temp-env.js";

export type FakePipeFactory = NonNullable<ExternalAgentServiceOptions["pipeFactory"]>;
export type FakePipeOptions = Parameters<FakePipeFactory>[0];
export type FakePipe = Awaited<ReturnType<FakePipeFactory>>;
export interface FakeRpcMessage {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string };
}
export interface FakeAcpConfigOption {
  id: string;
  name?: string;
  category: string;
  type?: string;
  currentValue?: string;
  options: Array<{ value: string; name: string }>;
}
export interface FakeAcpTurnContext {
  id: number | string;
  sessionId: string;
  promptText: string;
  promptBlocks: Array<Record<string, unknown>>;
  isSteer: boolean;
  mcpUrl?: string;
  mcpAuth?: string;
  emitThought: (text: string) => void;
  emitText: (text: string) => void;
  emitTool: (title: string, extra?: Record<string, unknown>) => void;
  emitUpdate: (update: Record<string, unknown>) => void;
  finish: (stopReason?: string) => void;
  onCancel: (fn: () => void) => void;
}
export interface FakePipeContext {
  options: FakePipeOptions;
  emit: (payload: unknown) => void;
  reply: (id: number | string, result: unknown) => void;
  replyError: (id: number | string, code: number, message: string) => void;
  crash: (code?: number) => void;
}
export type FakeRpcHandler = (msg: FakeRpcMessage, pipe: FakePipeContext) => unknown | Promise<unknown>;
export interface FakeAcpHarnessOptions {
  capabilities?: Record<string, unknown>;
  resume?: boolean;
  loadSession?: boolean;
  httpMcp?: boolean;
  image?: boolean;
  systemPromptAppend?: boolean;
  autoFinish?: boolean;
  sessionIdPrefix?: string;
  configOptions?: FakeAcpConfigOption[];
  availableCommands?: Array<{ name: string; description?: string }> | false;
  sessionNewError?: { code: number; message: string };
  replayOnResume?: Array<Record<string, unknown>>;
  codexModels?: Array<Record<string, unknown>>;
  codexThreadModel?: string;
  codexAccount?: Record<string, unknown>;
  codexRateLimits?: Record<string, unknown>;
  handlers?: Record<string, FakeRpcHandler>;
  onTurn?: (turn: FakeAcpTurnContext) => void | Promise<void>;
  onCodexTurn?: (params: Record<string, unknown>, pipe: FakePipeContext) => void | Promise<void>;
}

const DEFAULT_CONFIG_OPTIONS: FakeAcpConfigOption[] = [
  {
    id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-neon",
    options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
  },
  {
    id: "thought_level", name: "Thinking Level", category: "thought_level", type: "select", currentValue: "high",
    options: [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }],
  },
];
const DEFAULT_COMMANDS = [{ name: "plan" }, { name: "grill-me" }, { name: "learn" }];
export const DEFAULT_CODEX_MODELS = [
  { id: "test-model", displayName: "Test", isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "high" }] },
];

function makeSessionEmitters(getPipe: () => FakePipeContext, getSid: () => string) {
  const emitUpdate = (update: Record<string, unknown>, sid = getSid()) =>
    getPipe().emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update } });
  return {
    emitUpdate,
    emitText: (text: string, sid?: string) =>
      emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }, sid),
    emitThought: (text: string, sid?: string) =>
      emitUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } }, sid),
    emitTool: (title: string, extra?: Record<string, unknown>) =>
      emitUpdate({ sessionUpdate: "tool_call", toolCallId: `tc-${Date.now()}`, title, ...extra }),
  };
}

export function createFakeAcpPipe(options: FakeAcpHarnessOptions = {}) {
  const sent: FakeRpcMessage[] = [];
  const seenPrompts: string[] = [];
  const seenPromptBlocks: Array<Array<Record<string, unknown>>> = [];
  const seenSystemPromptAppends: string[] = [];
  const seenConfigChanges: Array<Record<string, unknown>> = [];
  const pipes: FakePipeContext[] = [];
  let sessionSeq = 0;
  let threadSeq = 0;
  let turnSeq = 0;
  let cancelCount = 0;
  let latestSessionId = "";
  let latestThreadId = "native-thread";
  let latestTurnId = "native-turn";
  let finishLatestPrompt: ((stopReason?: string) => void) | undefined;

  const configOptions = options.configOptions ?? DEFAULT_CONFIG_OPTIONS;
  const commands = options.availableCommands === undefined ? DEFAULT_COMMANDS : options.availableCommands;
  const staticReplies: Record<string, () => unknown> = {
    initialize: () => ({
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: options.loadSession !== false,
        mcpCapabilities: { http: options.httpMcp !== false },
        promptCapabilities: { image: options.image !== false },
        sessionCapabilities: options.resume === false ? {} : { resume: {} },
        ...(options.systemPromptAppend === false ? {} : { _meta: { antigravity: { systemPrompt: { append: true } } } }),
        ...options.capabilities,
      },
    }),
    "config/read": () => ({ config: {} }),
    "model/list": () => ({ data: options.codexModels ?? DEFAULT_CODEX_MODELS }),
    "account/read": () => ({ account: options.codexAccount ?? { type: "chatgpt" } }),
    "account/rateLimits/read": () => options.codexRateLimits ?? { ordinaryUsageAllowed: true, rateLimitsByLimitId: {} },
  };

  const pipeFactory: FakePipeFactory = async (spec) => {
    let resolveExit!: (code: number) => void;
    const exited = new Promise<number>((r) => {
      resolveExit = r;
    });
    let sessionId = "";
    let mcpUrl: string | undefined;
    let mcpAuth: string | undefined;
    let activePromptId: number | string | undefined;
    let cancelCb: (() => void) | undefined;

    const emit = (payload: unknown) => spec.onStdout(Buffer.from(`${JSON.stringify(payload)}\n`));
    const reply = (id: number | string, result: unknown) =>
      queueMicrotask(() => emit({ jsonrpc: "2.0", id, result }));
    const replyError = (id: number | string, code: number, message: string) =>
      queueMicrotask(() => emit({ jsonrpc: "2.0", id, error: { code, message } }));
    const pipeCtx: FakePipeContext = {
      options: spec,
      emit,
      reply,
      replyError,
      crash: (c = 1) => resolveExit(c),
    };
    const emitters = makeSessionEmitters(() => pipeCtx, () => sessionId);
    pipes.push(pipeCtx);

    const handle = (msg: FakeRpcMessage) => {
      sent.push(msg);
      const { method, id } = msg;
      if (!method) return;
      const custom = options.handlers?.[method];
      if (custom) {
        void Promise.resolve(custom(msg, pipeCtx)).then((res) => {
          if (res !== undefined && id !== undefined) reply(id, res);
        });
        return;
      }
      const params = msg.params ?? {};
      if (id !== undefined && staticReplies[method]) return reply(id, staticReplies[method]!());

      if ((method === "session/new" || method === "session/resume" || method === "session/load") && id !== undefined) {
        if (options.sessionNewError && method === "session/new") {
          return replyError(id, options.sessionNewError.code, options.sessionNewError.message);
        }
        const meta = (params._meta ?? {}) as { antigravity?: { systemPrompt?: { append?: string } } };
        const append = meta.antigravity?.systemPrompt?.append;
        if (typeof append === "string") seenSystemPromptAppends.push(append);
        sessionId = typeof params.sessionId === "string" && params.sessionId
          ? params.sessionId
          : `${options.sessionIdPrefix ?? "acp-sess"}-${++sessionSeq}`;
        latestSessionId = sessionId;
        const servers = params.mcpServers as Array<{ url?: string; headers?: Array<{ value?: string }> }> | undefined;
        mcpUrl = servers?.[0]?.url;
        mcpAuth = servers?.[0]?.headers?.[0]?.value;
        if (method !== "session/new") for (const f of options.replayOnResume ?? []) emit(f);
        if (commands) emitters.emitUpdate({ sessionUpdate: "available_commands_update", availableCommands: commands });
        reply(id, { sessionId, configOptions });
      } else if (method === "session/set_config_option" && id !== undefined) {
        seenConfigChanges.push(params);
        reply(id, { configOptions });
      } else if (method === "session/prompt" && id !== undefined) {
        const blocks = Array.isArray(params.prompt) ? (params.prompt as Array<Record<string, unknown>>) : [];
        const promptText = blocks.map((b) => (typeof b.text === "string" ? b.text : "")).filter(Boolean).join("\n");
        seenPrompts.push(promptText);
        seenPromptBlocks.push(blocks);
        const isSteer = activePromptId !== undefined;
        if (activePromptId !== undefined) {
          emit({ jsonrpc: "2.0", id: activePromptId, result: { stopReason: "end_turn" } });
        }
        activePromptId = id;
        const finish = (stopReason = "end_turn") => {
          if (activePromptId === id) activePromptId = undefined;
          emit({ jsonrpc: "2.0", id, result: { stopReason } });
        };
        finishLatestPrompt = finish;
        const turn: FakeAcpTurnContext = {
          id, sessionId, promptText, promptBlocks: blocks, isSteer, mcpUrl, mcpAuth, finish,
          ...emitters, onCancel: (fn) => { cancelCb = fn; },
        };
        if (options.onTurn) {
          void options.onTurn(turn);
        } else if (options.autoFinish !== false) {
          turn.emitText("ok");
          turn.finish();
        }
      } else if (method === "session/cancel") {
        cancelCount += 1;
        if (cancelCb) {
          cancelCb();
        } else if (activePromptId !== undefined) {
          const prev = activePromptId;
          activePromptId = undefined;
          emit({ jsonrpc: "2.0", id: prev, result: { stopReason: "cancelled" } });
        }
      } else if ((method === "thread/start" || method === "thread/resume") && id !== undefined) {
        latestThreadId = typeof params.threadId === "string" ? params.threadId : `native-thread-${++threadSeq}`;
        reply(id, { thread: { id: latestThreadId }, model: options.codexThreadModel });
      } else if (method === "turn/start" && id !== undefined) {
        latestTurnId = `native-turn-${++turnSeq}`;
        reply(id, { turn: { id: latestTurnId } });
        if (options.onCodexTurn) queueMicrotask(() => void options.onCodexTurn?.(params, pipeCtx));
      } else if (method === "turn/interrupt" && id !== undefined) {
        cancelCount += 1;
        reply(id, {});
      } else if (id !== undefined) {
        reply(id, {});
      }
    };

    return {
      write: (data: string) => {
        for (const line of data.split("\n")) {
          if (line.trim()) handle(JSON.parse(line) as FakeRpcMessage);
        }
      },
      close: () => resolveExit(0),
      cleanup: async () => true,
      exited,
    };
  };

  const requirePipe = () => {
    const p = pipes.at(-1);
    if (!p) throw new Error("No fake ACP pipe has been spawned yet");
    return p;
  };
  return {
    pipeFactory,
    sent,
    seenPrompts,
    seenPromptBlocks,
    seenSystemPromptAppends,
    seenConfigChanges,
    pipes,
    get latestPipe() {
      return pipes.at(-1);
    },
    get latestSessionId() {
      return latestSessionId;
    },
    get latestThreadId() {
      return latestThreadId;
    },
    get latestTurnId() {
      return latestTurnId;
    },
    get cancelCount() {
      return cancelCount;
    },
    emit: (payload: unknown) => requirePipe().emit(payload),
    ...makeSessionEmitters(requirePipe, () => latestSessionId),
    emitFinish: (stopReason = "end_turn") => finishLatestPrompt?.(stopReason),
    completeCodexTurn: (status = "completed") =>
      requirePipe().emit({
        method: "turn/completed",
        params: { threadId: latestThreadId, turn: { id: latestTurnId, status } },
      }),
    crash: (code = 1) => requirePipe().crash(code),
  };
}

export type FakeAcpHarness = ReturnType<typeof createFakeAcpPipe>;

export function makeCodexRole(id: string, executable: string, modelId = "gpt-5-codex") {
  return {
    id,
    label: `Codex ${id}`,
    whenToUse: "Ext",
    prompt: "Ext",
    enabled: true,
    modelId,
    thinkingLevel: "high" as const,
    external: { kind: "codex" as const, envId: "local", executable, verifiedAt: 1_700_000_000_000 },
  };
}

/** Keep the probe and execution on the same synthetic native pipe and Env. */
export async function createCodexMember(hub: KuloHub, service: ExternalAgentService, executable: string, name: string, modelId = "gpt-5-codex") {
  const binding = { kind: "codex", envId: "local", executable } as const;
  const response = await service.request({ operation: "probe", binding });
  if (response.type !== "detection") throw new Error("Missing fixture Codex detection");
  const { version, accountRef, models, capabilities } = response.detection;
  if (!version || !accountRef || !capabilities.mainBrain || !models.some(m => m.id === modelId)) {
    throw new Error("Fixture Codex probe did not verify its model, version and account");
  }
  const now = Date.now();
  return saveClientMember(hub, name, { ...binding, id: "codex:local", verifiedAt: now, updatedAt: now, version, accountRef, models, capabilities }, modelId);
}

export async function createCodexHubFixture(opts: {
  roleId: string;
  projName: string;
  files: Record<string, string>;
  useFxRoot?: boolean;
  toolHandler?: ExternalAgentServiceOptions["toolHandler"];
  onReq?: (
    req: ExternalAgentRequest,
    next: () => ReturnType<ExternalAgentService["request"]>,
  ) => ReturnType<ExternalAgentService["request"]>;
  onCodexTurn: (
    params: Record<string, unknown>,
    pipe: FakePipeContext,
    ctxRef: { hub: KuloHub; acp: FakeAcpHarness; projectDir: string },
  ) => unknown;
}) {
  const root = useTempDir(`kulo-${opts.roleId}-`);
  const projectDir = path.join(root, "demo");
  writeTree(projectDir, opts.files);
  const bin = makeExecutable(root, "bin/codex", "#!/bin/sh\necho 'codex 0.1.0'\n");
  const fx = await createHubFixture({
    enableLocalEnv: true,
    config: { roles: { [opts.roleId]: makeCodexRole(opts.roleId, bin) } },
    orchestrator: () => "Reviewed",
  });
  const project = await fx.hub.projects.create({
    commandId: `proj-${opts.roleId}`,
    name: opts.projName,
    deviceId: "local",
    workspaceDir: projectDir,
  });
  const useFxRoot = opts.useFxRoot ?? true;
  const regRoot = useFxRoot ? fx.dir : root;
  const scratchRoot = useFxRoot ? path.join(fx.localEnvRoot, "scratch") : path.join(root, "workspace/scratch");
  const registry = new ProjectDirectoryRegistry({
    deviceId: "local",
    filePath: path.join(regRoot, "native-control/grants.json"),
    scratchRoot,
  });
  registry.authorize({
    id: project.directoryId,
    projectId: project.id,
    path: projectDir,
    operationId: `grant-${opts.roleId}`,
  });
  const codexModels = [{
    id: "gpt-5-codex", model: "gpt-5-codex",
    displayName: "GPT-5 Codex",
    isDefault: true,
    supportedReasoningEfforts: [{ reasoningEffort: "high" }],
  }];
  let acp!: FakeAcpHarness;
  acp = createFakeAcpPipe({
    codexModels, codexThreadModel: "gpt-5-codex",
    handlers: { "account/read": () => ({ account: { type: "chatgpt" }, userId: "local-fixture" }) },
    onCodexTurn: (params, pipe) => opts.onCodexTurn(params, pipe, { hub: fx.hub, acp, projectDir }),
  });
  const service = new ExternalAgentService({
    envId: "local",
    rootDir: useFxRoot ? fx.localEnvRoot : path.join(root, "workspace"),
    projectRegistry: registry,
    pipeFactory: acp.pipeFactory,
    ...(opts.toolHandler ? { toolHandler: opts.toolHandler } : {}),
  });
  registerCleanup(() => service.close());
  vi.spyOn(fx.hub.envManager, "requestExternalAgent").mockImplementation((_e, req) =>
    opts.onReq ? opts.onReq(req, () => service.request(req)) : service.request(req),
  );
  const member = await createCodexMember(fx.hub, service, bin, opts.roleId);
  return { root, projectDir, fx, project, acp, service, member };
}

export async function callMcpJsonRpc(url: string, authHeader: string, body: unknown) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: authHeader },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}
