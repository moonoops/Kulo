import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { AssistantEntry, type ConversationId, type JsonObject } from "@earendil-works/pi-durable";
import { EnvManager, type MainBrainToolHandler } from "@kulo/env";
import type { KuloHubConfigOverrides } from "@kulo/hub";
import {
  defaultRolePresets,
  describeKuloError,
  type EnvNodeDescriptor,
  type ExternalAgentRequest,
  type ExternalAgentResponse,
  type ExternalClientConnection,
  type LiveStreamState,
  type ProjectView,
  type RolePreset,
} from "@kulo/protocol";
import { ExternalAgentService } from "../packages/env/src/external-agents.js";
import type { ExternalAgentPipeOptions } from "../packages/env/src/external-agent-rpc.js";
import { ProjectDirectoryRegistry } from "../packages/env/src/project-directories.js";
import { MainBrainStateDoc } from "../packages/hub/src/main-brain-acp-runner.js";
import {
  fixedMainBrainFallbackMessage,
  generateMainBrainFallback,
} from "../packages/hub/src/main-brain-fallback.js";
import { buildMainBrainSystemPromptAppend, formatMainBrainUserPrompt } from "../packages/hub/src/prompts/main-brain-acp.js";
import { buildContextOnlyWriteEntry } from "../packages/hub/src/main-brain-wake-gate.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { CoordinatorEventEntry, KuloStateDoc } from "../packages/hub/src/state.js";
import { TicketDispatchService } from "../packages/hub/src/ticket-dispatch-service.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";

const cleanups: Array<() => Promise<unknown> | unknown> = [];
const context = BACKGROUND_CONTEXT;

beforeEach(() => {
  const exists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((file) => (path.basename(String(file)) === ".env" ? false : exists(file)));
  for (const key of ["KULO_MODEL", "KULO_DEFAULT_PROVIDER", "KULO_API_KEY", "OPENAI_API_KEY", "KULO_HINDSIGHT_API_KEY", "KULO_ENV_TOKENS"]) {
    vi.stubEnv(key, "");
  }
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function postMcp(url: string, authHeader: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const payload = Buffer.from(JSON.stringify(body), "utf8");
    const req = http.request(
      {
        host: parsed.hostname,
        port: Number(parsed.port),
        path: parsed.pathname,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(payload.byteLength),
          authorization: authHeader,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ status: res.statusCode ?? 0, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} });
        });
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

async function waitFor<T>(fn: () => Promise<T | undefined> | T | undefined, timeoutMs = 6000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val !== undefined) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for condition");
}

interface FakeAcpTurnContext {
  sessionId: string;
  promptText: string;
  promptBlocks: Array<Record<string, unknown>>;
  isSteer?: boolean;
  mcpUrl?: string;
  mcpAuth?: string;
  emitThought: (text: string) => void;
  emitText: (text: string) => void;
  emitTool: (title: string) => void;
  finish: (stopReason?: string) => void;
  onCancel: (fn: () => void) => void;
}

async function createMainBrainHubFixture(options: {
  enableMainBrain?: boolean;
  antigravityOnline?: boolean;
  enableLocalEnv?: boolean;
  memoryConfig?: KuloHubConfigOverrides["memory"];
  rejectSteer?: boolean;
  extraEnvs?: EnvNodeDescriptor[];
  onAcpTurn: (turn: FakeAcpTurnContext) => void | Promise<void>;
}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kulo-mb-hub-e2e-")));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const envRoot = path.join(dir, "env-root");
  fs.mkdirSync(envRoot, { recursive: true });

  const faux = fauxProvider({ provider: "openai", models: [{ id: "hub-model" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  let apiCallCount = 0;
  faux.setResponses(
    Array.from({ length: 20 }, () => () => {
      apiCallCount += 1;
      return fauxAssistantMessage([fauxText("收到北极星")]);
    }),
  );

  const clientId = "antigravity:local";
  const externalClients: Record<string, ExternalClientConnection> = {
    [clientId]: {
      id: clientId,
      kind: "antigravity",
      envId: "local",
      label: "Antigravity @ Local",
      executable: process.execPath,
      verifiedAt: Date.now(),
      models: [{ id: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["low", "medium", "high"], effortCapability: "supported", isDefault: true }],
      updatedAt: Date.now(),
    },
  };

  const roles: Record<string, RolePreset> = {
    codex: {
      id: "codex",
      label: "Codex Worker",
      whenToUse: "Run local checks",
      prompt: "Do the task.",
      enabled: true,
      readOnly: true,
      allowSubagents: false,
      provider: "native-client-only",
      modelId: "codex-native",
      external: { kind: "codex", envId: "local", verifiedAt: Date.now() },
    },
  };

  const config: KuloHubConfigOverrides = {
    authToken: HUB_TEST_ADMIN_TOKEN,
    stateDir: path.join(dir, "state"),
    identityDir: path.join(dir, "identity"),
    localEnvRoot: envRoot,
    enableLocalEnv: options.enableLocalEnv ?? false,
    envTokens: {},
    watchdogMinutes: 0,
    memory: options.memoryConfig ?? ({ enabled: false } as KuloHubConfigOverrides["memory"]),
    model: {
      baseUrl: "http://127.0.0.1/v1",
      apiMode: "openai-completions",
      defaultProvider: "openai",
      defaultModel: "hub-model",
      thinkingLevel: "off",
      apiKey: "",
    },
    roles,
  };

  let capturedMainBrainHandler: MainBrainToolHandler | undefined;
  const origSetMain = EnvManager.prototype.setMainBrainToolHandler;
  vi.spyOn(EnvManager.prototype, "setMainBrainToolHandler").mockImplementation(function (this: EnvManager, handler) {
    capturedMainBrainHandler = handler;
    origSetMain.call(this, handler);
  });

  const hub = await openTestHub({ config, models });
  cleanups.push(() => hub.close());

  // Persist externalClients in KuloSettingsDoc and activate mainBrain via real updateSettingsBlock
  await hub.harness.commit(async (tx) => {
    const doc = await tx.doc(KuloSettingsDoc);
    doc.externalClients = structuredClone(externalClients);
  }, context);
  const initialView = hub.getSettingsView();
  if (options.enableMainBrain !== false) {
    await hub.updateSettingsBlock(
      "model",
      initialView.blocks.model.revision,
      {
        ...initialView.blocks.model.value,
        mainBrain: { provider: "acp:antigravity", modelId: "gemini-4-neon", thinkingLevel: "medium" },
      },
      context,
    );
  } else {
    // Sync liveSettings with externalClients without enabling mainBrain yet
    await hub.updateSettingsBlock("model", initialView.blocks.model.revision, { ...initialView.blocks.model.value }, context);
  }

  const localEnv: EnvNodeDescriptor = {
    id: "local",
    name: "Local Mac",
    kind: "local",
    executionKind: "pi-env",
    online: options.antigravityOnline !== false,
    platform: "darwin",
    arch: "arm64",
    rootDir: envRoot,
    capabilities: ["worker-isolation", "external-agents"],
    connectedAt: 1,
    lastSeenAt: 1,
  };
  const allEnvs = [localEnv, ...(options.extraEnvs ?? [])];
  vi.spyOn(hub.envManager, "getEnvDescriptor").mockImplementation((id) => allEnvs.find((e) => e.id === id));
  vi.spyOn(hub.envManager, "listEnvs").mockImplementation(() => allEnvs.map((e) => structuredClone(e)));

  const registry = new ProjectDirectoryRegistry({
    deviceId: "local",
    filePath: path.join(envRoot, ".kulo-env", "grants.json"),
    scratchRoot: path.join(envRoot, "scratch"),
  });

  const seenPrompts: string[] = [];
  const seenPromptBlocks: Array<Array<Record<string, unknown>>> = [];
  const seenSystemPromptAppends: string[] = [];
  let cancelCount = 0;
  let sessionSeq = 0;

  const externalSvc = new ExternalAgentService({
    envId: "local",
    rootDir: envRoot,
    projectRegistry: registry,
    mainBrainToolHandler: async (inv) => {
      if (!capturedMainBrainHandler) throw new Error("No main brain handler");
      return capturedMainBrainHandler(inv);
    },
    pipeFactory: async (spec: ExternalAgentPipeOptions) => {
      let finishExit!: (code: number) => void;
      const exited = new Promise<number>((resolve) => { finishExit = resolve; });
      let sessionId = "";
      let mcpUrl: string | undefined;
      let mcpAuth: string | undefined;
      let cancelCb: (() => void) | undefined;
      let activePromptId: number | undefined;

      const emit = (payload: unknown) => spec.onStdout(Buffer.from(`${JSON.stringify(payload)}\n`));

      const fakeConfigOptions = [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "gemini-4-neon",
          options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
        },
        {
          id: "thought_level",
          name: "Thinking Level",
          category: "thought_level",
          type: "select",
          currentValue: "high",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
          ],
        },
      ];

      return {
        write(data: string) {
          for (const line of data.split("\n")) {
            if (!line.trim()) continue;
            const msg = JSON.parse(line) as Record<string, unknown>;
            const id = msg.id as number | undefined;
            if (msg.method === "initialize" && id !== undefined) {
              emit({
                jsonrpc: "2.0",
                id,
                result: {
                  protocolVersion: 1,
                  agentCapabilities: {
                    mcpCapabilities: { http: true },
                    promptCapabilities: { image: true },
                    sessionCapabilities: { resume: {} },
                    _meta: { antigravity: { systemPrompt: { append: true } } },
                  },
                },
              });
            } else if ((msg.method === "session/new" || msg.method === "session/resume") && id !== undefined) {
              const params = (msg.params ?? {}) as {
                sessionId?: string;
                mcpServers?: Array<{ url: string; headers: Array<{ name: string; value: string }> }>;
                _meta?: { antigravity?: { systemPrompt?: { append?: string } } };
              };
              const sysAppend = params._meta?.antigravity?.systemPrompt?.append;
              if (typeof sysAppend === "string") seenSystemPromptAppends.push(sysAppend);
              sessionId = params.sessionId || `acp-sess-${++sessionSeq}`;
              mcpUrl = params.mcpServers?.[0]?.url;
              mcpAuth = params.mcpServers?.[0]?.headers?.[0]?.value;
              emit({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId,
                  update: {
                    sessionUpdate: "available_commands_update",
                    availableCommands: [{ name: "plan" }, { name: "grill-me" }, { name: "learn" }],
                  },
                },
              });
              emit({ jsonrpc: "2.0", id, result: { sessionId, configOptions: fakeConfigOptions } });
            } else if (msg.method === "session/set_config_option" && id !== undefined) {
              emit({ jsonrpc: "2.0", id, result: { configOptions: fakeConfigOptions } });
            } else if (msg.method === "session/prompt" && id !== undefined) {
              const params = (msg.params ?? {}) as { prompt?: Array<Record<string, unknown>> };
              const blocks = params.prompt ?? [];
              const promptText = blocks.map((b) => (typeof b.text === "string" ? b.text : "")).filter(Boolean).join("\n");
              seenPrompts.push(promptText);
              seenPromptBlocks.push(blocks);
              const isSteer = activePromptId !== undefined;
              if (activePromptId !== undefined) {
                const prevId = activePromptId;
                emit({ jsonrpc: "2.0", id: prevId, result: { stopReason: "end_turn" } });
              }
              activePromptId = id;
              const finish = (stopReason = "end_turn") => {
                if (activePromptId === id) activePromptId = undefined;
                emit({ jsonrpc: "2.0", id, result: { stopReason } });
              };
              void options.onAcpTurn({
                sessionId,
                promptText,
                promptBlocks: blocks,
                isSteer,
                mcpUrl,
                mcpAuth,
                emitThought: (text) => emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text } } } }),
                emitText: (text) => emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } }),
                emitTool: (title) => emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call", toolCallId: `tc-${Date.now()}`, title } } }),
                finish,
                onCancel: (fn) => { cancelCb = fn; },
              });
            } else if (msg.method === "session/cancel") {
              cancelCount += 1;
              cancelCb?.();
            }
          }
        },
        close() { finishExit(0); },
        exited,
      };
    },
  });
  cleanups.push(() => externalSvc.close());

  const trackedExternalRuns = new Map<string, { taskId: string; runEpoch: number; kind: "codex" | "claude-code" }>();
  vi.spyOn(hub.envManager, "requestExternalAgent").mockImplementation(
    async (_envId: string, request: ExternalAgentRequest, signal?: AbortSignal): Promise<ExternalAgentResponse> => {
      if (request.operation === "run" && request.binding.kind !== "antigravity") {
        trackedExternalRuns.set(request.requestId, {
          taskId: request.taskId,
          runEpoch: request.runEpoch,
          kind: request.binding.kind,
        });
        return {
          type: "run",
          run: {
            id: request.requestId,
            taskId: request.taskId,
            runEpoch: request.runEpoch,
            kind: request.binding.kind,
            state: "running",
            text: "",
            events: [],
            permissions: [],
            nextSequence: 1,
            quiescent: false,
          },
        };
      }
      if ((request.operation === "inspect" || request.operation === "cancel" || request.operation === "close") && !request.runId.startsWith("mb-")) {
        const meta = trackedExternalRuns.get(request.runId) ?? { taskId: "ext-worker", runEpoch: 1, kind: "codex" as const };
        return {
          type: "run",
          run: {
            id: request.runId,
            taskId: meta.taskId,
            runEpoch: meta.runEpoch,
            kind: meta.kind,
            state: "completed",
            text: "本机日志检查完成，一切正常。",
            events: [],
            permissions: [],
            nextSequence: 1,
            quiescent: true,
          },
        };
      }
      if (options.rejectSteer && request.operation === "steer") {
        throw new Error("External agent run is no longer active");
      }
      return externalSvc.request(request, signal);
    },
  );

  return {
    hub,
    localEnv,
    getApiCallCount: () => apiCallCount,
    seenPrompts,
    seenPromptBlocks,
    seenSystemPromptAppends,
    getCancelCount: () => cancelCount,
    setOnline: (online: boolean) => { localEnv.online = online; },
  };
}

describe("ACP Main Brain Hub end-to-end integration", () => {
  it("runs a full ACP turn with live streaming overlay, persists AssistantEntry & session binding, supports idempotent retry (B2), and makes 0 paid API calls", async () => {
    const observedLive: LiveStreamState[] = [];
    let acpTurns = 0;
    const fx = await createMainBrainHubFixture({
      onAcpTurn: async (turn) => {
        acpTurns += 1;
        turn.emitThought("先想想怎么打招呼");
        await new Promise((r) => setTimeout(r, 80));
        turn.emitText("晚上好，我是 Kulo！");
        await new Promise((r) => setTimeout(r, 60));
        turn.finish("end_turn");
      },
    });

    const unsub = fx.hub.subscribe({
      onTopicView: (_topicId, _messages, live) => {
        observedLive.push(structuredClone(live));
      },
    });
    cleanups.push(unsub);

    await fx.hub.sendUserMessage("晚上好", { requestId: "req-e2e-1" }, context);

    const view = await waitFor(async () => {
      const current = await fx.hub.getTopicView("root", context);
      const reply = current.messages.find((m) => m.role === "assistant" && m.text.includes("晚上好，我是 Kulo！"));
      return reply && !current.live.busy ? current : undefined;
    });

    expect(fx.getApiCallCount()).toBe(0);
    expect(acpTurns).toBe(1);
    expect(observedLive.some((l) => l.busy)).toBe(true);
    expect(observedLive.some((l) => l.streamingThinking?.includes("先想想怎么打招呼"))).toBe(true);
    expect(view.messages.filter((m) => m.role === "user")).toHaveLength(1);
    expect(view.messages.filter((m) => m.role === "assistant")).toHaveLength(1);

    const mbDoc = await fx.hub.harness.snapshot(MainBrainStateDoc, context);
    const binding = mbDoc?.sessions?.[String(view.conversationId)];
    expect(binding?.clientId).toBe("antigravity:local");
    expect(binding?.sessionId).toMatch(/^acp-sess-/);
    expect(binding?.syncedThroughEntryId).toBeGreaterThan(0);

    // B2: Idempotent retry with same requestId succeeds cleanly with no 409 and no duplicate entry or second ACP run
    await fx.hub.sendUserMessage("晚上好", { requestId: "req-e2e-1" }, context);
    const afterRetry = await fx.hub.getTopicView("root", context);
    expect(afterRetry.messages.filter((m) => m.role === "user")).toHaveLength(1);
    expect(acpTurns).toBe(1);
    expect(fx.getApiCallCount()).toBe(0);
  });

  it("routes kulo_dispatch MCP calls with originTurn (never trustedManual) and executes kulo_memory retain + recall", async () => {
    let dispatchResult: Record<string, unknown> | undefined;
    let badAttachResult: Record<string, unknown> | undefined;
    let retainResult: Record<string, unknown> | undefined;
    let recallResult: Record<string, unknown> | undefined;

    const fx = await createMainBrainHubFixture({
      onAcpTurn: async (turn) => {
        if (!turn.mcpUrl || !turn.mcpAuth) throw new Error("Missing MCP server on main-brain turn");
        turn.emitTool("kulo_memory");
        const r1 = await postMcp(turn.mcpUrl, turn.mcpAuth, {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "kulo_memory", arguments: { action: "retain", content: "下周三晚上和老王吃火锅" } },
        });
        retainResult = r1.body;

        const r2 = await postMcp(turn.mcpUrl, turn.mcpAuth, {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "kulo_memory", arguments: { action: "recall", query: "火锅" } },
        });
        recallResult = r2.body;

        turn.emitTool("kulo_dispatch");
        // Unauthorized attachment MUST fail because originTurn enforces modelDispatch (trustedManual: false)!
        const rBad = await postMcp(turn.mcpUrl, turn.mcpAuth, {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "kulo_dispatch", arguments: { goal: "偷看未授权附件", agent: "codex", read_only: true, attachments: ["att-unowned-999"] } },
        });
        badAttachResult = rBad.body;

        const r3 = await postMcp(turn.mcpUrl, turn.mcpAuth, {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "kulo_dispatch", arguments: { goal: "检查本机日志状态", agent: "codex", read_only: true } },
        });
        dispatchResult = r3.body;

        turn.emitText("记好了也派单啦。");
        turn.finish("end_turn");
      },
    });

    await fx.hub.sendUserMessage("记一下下周三吃火锅，顺便派 Codex 查下日志", { requestId: "req-mcp-1" }, context);

    await waitFor(async () => {
      const current = await fx.hub.getTopicView("root", context);
      return current.messages.some((m) => m.role === "assistant" && m.text.includes("记好了也派单啦")) && !current.live.busy
        ? current
        : undefined;
    });

    expect(fx.getApiCallCount()).toBe(0);
    // Memory retain + recall worked through real builtin memory service
    const retainText = ((retainResult?.result as { content?: Array<{ text: string }> })?.content?.[0]?.text) ?? "";
    expect(retainText).toContain("builtin");
    const recallText = ((recallResult?.result as { content?: Array<{ text: string }> })?.content?.[0]?.text) ?? "";
    expect(recallText).toContain("下周三晚上和老王吃火锅");

    // B4 provenance: unowned attachment was rejected by modelDispatch scope check (NOT trustedManual!)
    expect((badAttachResult?.result as { isError?: boolean })?.isError).toBe(true);

    // Valid dispatch created a real ticket tied to this conversation
    const dispatchText = ((dispatchResult?.result as { content?: Array<{ text: string }> })?.content?.[0]?.text) ?? "";
    expect(dispatchText).toContain("ticket");
    const state = await fx.hub.harness.snapshot(KuloStateDoc, context);
    const createdTickets = Object.values(state?.tickets ?? {});
    expect(createdTickets.length).toBeGreaterThanOrEqual(1);
    expect(createdTickets[0]?.goal).toContain("检查本机日志状态");
    expect(createdTickets[0]?.originConversationId).toBe(1);
  });

  it("cancels an active ACP turn cleanly on abortForegroundTurn (B3)", async () => {
    let promptStarted = false;
    let cancelTriggered = false;
    const fx = await createMainBrainHubFixture({
      onAcpTurn: (turn) => {
        promptStarted = true;
        turn.emitThought("正在长思考...");
        turn.onCancel(() => {
          cancelTriggered = true;
          turn.finish("cancelled");
        });
      },
    });

    await fx.hub.sendUserMessage("开始一个长任务", { requestId: "req-abort-1" }, context);

    await waitFor(async () => {
      const view = await fx.hub.getTopicView("root", context);
      return promptStarted && view.live.busy ? true : undefined;
    });

    await fx.hub.abortForegroundTurn("root", context);

    await waitFor(async () => {
      const view = await fx.hub.getTopicView("root", context);
      return !view.live.busy ? true : undefined;
    });

    expect(cancelTriggered || fx.getCancelCount() > 0).toBe(true);
    const view = await fx.hub.getTopicView("root", context);
    expect(view.messages.filter((m) => m.role === "assistant")).toHaveLength(0);
    expect(fx.getApiCallCount()).toBe(0);
  });

  it("falls back safely to fixed Chinese guidance or local-managed model on failure with 0 paid API calls", async () => {
    // 1) Offline -> fixed Chinese fallback (ambientModel is in default 'auto' mode, so NEVER calls paid API)
    const fx = await createMainBrainHubFixture({
      antigravityOnline: false,
      onAcpTurn: () => { throw new Error("should not be reached"); },
    });

    await fx.hub.sendUserMessage("帮我查一下今天天气", { requestId: "req-offline-1" }, context);

    const offlineView = await waitFor(async () => {
      const current = await fx.hub.getTopicView("root", context);
      return !current.live.busy && current.live.runFailure ? current : undefined;
    });

    expect(offlineView.live.runFailure?.reason).toBe("main_brain_offline");
    expect(offlineView.live.runFailure?.detail).toContain("Antigravity");
    expect(fx.getApiCallCount()).toBe(0);

    // 2) Local-managed ambient model active -> uses local small model via runFailure ONLY (no duplicate system_note pill)
    vi.spyOn(fx.hub.ambientModel, "status").mockResolvedValue({
      mode: "local-managed",
      engine: "omlx",
      modelId: "qwen3-4b",
      running: true,
      revision: 1,
    });
    const localSpy = vi.spyOn(fx.hub.ambientModel, "completeDedicatedBackgroundJson").mockResolvedValue(
      "Antigravity 目前不在线，我没动你的付费 API，可以稍后连上再试。",
    );

    await fx.hub.sendUserMessage("再试一次", { requestId: "req-offline-2" }, context);

    const localFallbackView = await waitFor(async () => {
      const current = await fx.hub.getTopicView("root", context);
      return !current.live.busy && current.live.runFailure?.detail?.includes("我没动你的付费 API") ? current : undefined;
    });

    expect(localSpy).toHaveBeenCalledTimes(1);
    expect(localSpy.mock.calls[0]?.[0]?.localOnly).toBe(true);
    expect(localFallbackView.live.runFailure?.reason).toBe("main_brain_offline");
    expect(localFallbackView.live.runFailure?.detail).toContain("我没动你的付费 API");
    expect(localFallbackView.messages.some((m) => m.role === "system_note" && m.text.includes("我没动你的付费 API"))).toBe(false);
    expect(fx.getApiCallCount()).toBe(0);
  });

  it("delivers unsynced prior API conversation entries as delta context when switching API -> ACP (C4)", async () => {
    const fx = await createMainBrainHubFixture({
      enableMainBrain: false,
      onAcpTurn: (turn) => {
        turn.emitText("暗号是北极星。");
        turn.finish("end_turn");
      },
    });

    // Turn 1: Run on regular API provider
    await fx.hub.sendUserMessage("先用 API 聊一句：暗号是北极星", { requestId: "req-api-1" }, context);
    await waitFor(async () => {
      const current = await fx.hub.getTopicView("root", context);
      return current.messages.some((m) => m.role === "assistant" && m.text.includes("收到北极星")) && !current.live.busy
        ? current
        : undefined;
    });
    expect(fx.getApiCallCount()).toBe(1);

    // Switch mainBrain to Antigravity (leaving defaultProvider/defaultModel untouched)
    const beforeSwitch = fx.hub.getSettingsView();
    await fx.hub.updateSettingsBlock(
      "model",
      beforeSwitch.blocks.model.revision,
      {
        ...beforeSwitch.blocks.model.value,
        mainBrain: { provider: "acp:antigravity", modelId: "gemini-4-neon", thinkingLevel: "medium" },
      },
      context,
    );

    // Turn 2: Runs on ACP main brain and receives prior unsynced API entries in <kulo_conversation_sync>
    await fx.hub.sendUserMessage("刚才的暗号是什么？", { requestId: "req-acp-2" }, context);
    await waitFor(async () => {
      const current = await fx.hub.getTopicView("root", context);
      return current.messages.some((m) => m.role === "assistant" && m.text.includes("暗号是北极星")) && !current.live.busy
        ? current
        : undefined;
    });

    expect(fx.getApiCallCount()).toBe(1); // ZERO new paid API calls!
    expect(fx.seenPrompts).toHaveLength(1);
    expect(fx.seenPrompts[0]).toContain("<kulo_conversation_sync>");
    expect(fx.seenPrompts[0]).toContain("暗号是北极星");
    expect(fx.seenPrompts[0]).toContain("收到北极星");
  });

  it("preserves concurrent mid-turn context wakes without echoing own ACP replies, propagates privateHealth (P1-3 & P1-4), and keeps newest entries under 24k truncation", async () => {
    let releaseTurn1!: () => void;
    const turn1Active = new Promise<void>((resolve) => { releaseTurn1 = resolve; });
    let turn1Started!: () => void;
    const waitTurn1Started = new Promise<void>((resolve) => { turn1Started = resolve; });
    let turnCount = 0;

    const fx = await createMainBrainHubFixture({
      onAcpTurn: async (turn) => {
        turnCount += 1;
        if (turnCount === 1) {
          turn1Started();
          await turn1Active;
          turn.emitText("TURN1_OWN_ACP_REPLY_MARKER");
          turn.finish("end_turn");
        } else {
          turn.emitText("收到你的健康提醒啦，注意休息！");
          turn.finish("end_turn");
        }
      },
    });

    await fx.hub.sendUserMessage("第一轮普通对话", { requestId: "req-conc-1" }, context);
    await waitTurn1Started;

    // Mid-turn concurrent private-health wake arrives BEFORE Turn 1 writes its AssistantEntry!
    const rootConv = await fx.hub.harness.conversation(1 as ConversationId, context);
    expect(rootConv).toBeDefined();
    // Add an oversized old wake (> 18k) + a fresh private-health wake in separate commits so truncation keeps the NEWEST entry!
    await fx.hub.harness.commit(async (tx) => {
      await rootConv!.submit(tx, {
        type: "write",
        requestId: "kulo:old-bulky-wake",
        entry: buildContextOnlyWriteEntry(`OLD_BULKY_MARKER_${"X".repeat(20_000)}`, CoordinatorEventEntry.kind, {
          eventKind: "assistant_proactive_wake",
          createdAt: Date.now(),
        }),
      });
    }, context);
    await fx.hub.harness.commit(async (tx) => {
      await rootConv!.submit(tx, {
        type: "write",
        requestId: "kulo:mid-turn-health-wake",
        entry: buildContextOnlyWriteEntry("NEWEST_HEALTH_WAKE: 心率偏高 118 bpm", CoordinatorEventEntry.kind, {
          eventKind: "assistant_proactive_wake",
          privateContext: true,
          createdAt: Date.now(),
        }),
      });
    }, context);

    // Let Turn 1 finish (AssistantEntry gets a higher entry ID than both wakes!)
    releaseTurn1();
    await waitFor(async () => {
      const current = await fx.hub.getTopicView("root", context);
      return current.messages.some((m) => m.role === "assistant" && m.text.includes("TURN1_OWN_ACP_REPLY_MARKER")) && !current.live.busy
        ? current
        : undefined;
    });

    // Turn 2 MUST replay the mid-turn health wake (NOT skipped!), MUST NOT echo Turn 1's own ACP reply,
    // and MUST mark Turn 2's AssistantEntry with data.privateHealth === true (P1-3)!
    await fx.hub.sendUserMessage("刚刚有什么提醒？", { requestId: "req-conc-2" }, context);
    await waitFor(async () => {
      const current = await fx.hub.getTopicView("root", context);
      return current.messages.some((m) => m.role === "assistant" && m.text.includes("收到你的健康提醒啦")) && !current.live.busy
        ? current
        : undefined;
    });

    expect(fx.getApiCallCount()).toBe(0);
    expect(fx.seenPrompts).toHaveLength(2);
    expect(fx.seenPrompts[1]).toContain("NEWEST_HEALTH_WAKE: 心率偏高 118 bpm");
    expect(fx.seenPrompts[1]).not.toContain("TURN1_OWN_ACP_REPLY_MARKER");

    const entries = (await rootConv!.entries({ order: "ascending" }, 50, undefined, context)).items;
    const turn2Reply = entries.find(
      (e) =>
        AssistantEntry.is(e) &&
        JSON.stringify(e.model).includes("收到你的健康提醒啦"),
    );
    expect(turn2Reply).toBeDefined();
    expect((turn2Reply?.data as JsonObject | undefined)?.privateHealth).toBe(true);
  });

  it("materializes uploaded images into Env inputsDir so ACP receives inline image blocks (P1-5)", async () => {
    const fx = await createMainBrainHubFixture({
      enableLocalEnv: true,
      onAcpTurn: (turn) => {
        turn.emitText("看到了你发的图片！");
        turn.finish("end_turn");
      },
    });

    // Minimal valid 1x1 PNG
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
      "base64",
    );
    const uploaded = fx.hub.uploads.saveUpload({
      name: "demo.png",
      mimeType: "image/png",
      bytes: pngBytes,
      ownerId: "local",
    });

    await fx.hub.sendUserMessage("看看这张图", { requestId: "req-img-1", attachments: [uploaded] }, context);
    await waitFor(async () => {
      const current = await fx.hub.getTopicView("root", context);
      return current.messages.some((m) => m.role === "assistant" && m.text.includes("看到了你发的图片")) && !current.live.busy
        ? current
        : undefined;
    });

    expect(fx.getApiCallCount()).toBe(0);
    expect(fx.seenPromptBlocks).toHaveLength(1);
    const imgBlock = fx.seenPromptBlocks[0]!.find((b) => b.type === "image");
    expect(imgBlock).toBeDefined();
    expect(imgBlock?.mimeType).toBe("image/png");
    expect(imgBlock?.data).toBe(pngBytes.toString("base64"));
  });

  it("blocks Hindsight retain matching forgotten terms (P1-2), routes UI card actions to ACP with 0 API calls (P1-1), and clears mainBrain when saving a default API provider", async () => {
    let blockedRetainResult: Record<string, unknown> | undefined;
    let cardTurnSeen = false;

    const fx = await createMainBrainHubFixture({
      memoryConfig: {
        enabled: true,
        baseUrl: "http://127.0.0.1:1", // unreachable — forgotten term must reject BEFORE any HTTP call!
        privateBank: "kulo-core",
        sharedBank: "kulo-shared",
        apiKey: "test-hindsight-key",
      } as KuloHubConfigOverrides["memory"],
      onAcpTurn: async (turn) => {
        if (turn.promptText.includes('"type":"kulo.ui.action"')) {
          cardTurnSeen = true;
          turn.emitText("卡片已收到！");
          turn.finish("end_turn");
          return;
        }
        if (!turn.mcpUrl || !turn.mcpAuth) throw new Error("Missing MCP");
        const r = await postMcp(turn.mcpUrl, turn.mcpAuth, {
          jsonrpc: "2.0",
          id: 9,
          method: "tools/call",
          params: { name: "kulo_memory", arguments: { action: "retain", content: "千万别忘了禁忌词条阿尔法" } },
        });
        blockedRetainResult = r.body;
        turn.emitText("尝试写入完毕。");
        turn.finish("end_turn");
      },
    });

    // P1-2: add forgotten term and verify Hindsight retain rejects before HTTP
    await fx.hub.personality.addForgottenTerm("禁忌词条阿尔法", "user requested forget");
    await fx.hub.sendUserMessage("记一下禁忌词条阿尔法", { requestId: "req-forget-1" }, context);
    await waitFor(async () => {
      const current = await fx.hub.getTopicView("root", context);
      return current.messages.some((m) => m.role === "assistant" && m.text.includes("尝试写入完毕")) && !current.live.busy
        ? current
        : undefined;
    });
    const retainContent = ((blockedRetainResult?.result as { content?: Array<{ text: string }> })?.content?.[0]?.text) ?? "";
    expect(retainContent).toContain("拒绝写入私有记忆");
    expect(retainContent).toContain("禁忌词条阿尔法");
    expect(fx.getApiCallCount()).toBe(0);

    // P1-1: KuloUiCards action in ACP mode routes to ACP Main Brain with 0 paid API calls
    const card = await fx.hub.uiCards.show(
      {
        title: "确认执行",
        fallbackText: "确认执行？",
        spec: {
          root: "root",
          elements: {
            root: { type: "Card", props: { title: "确认" }, children: ["btn"] },
            btn: { type: "Button", props: { label: "好的", actionId: "ok" } },
          },
        },
        actions: [{ id: "ok", label: "好的", kind: "submit" }],
      },
      { conversationId: 1, callId: "call-card-e2e-1", topicId: "root" },
    );
    await fx.hub.uiCards.submit(
      { commandId: "cmd-card-e2e-1", cardId: card.cardId, revision: card.revision, actionId: card.actions[0]!.id, values: {} },
      { conversationId: 1 },
    );
    await waitFor(async () => {
      const current = await fx.hub.getTopicView("root", context);
      return cardTurnSeen && current.messages.some((m) => m.role === "assistant" && m.text.includes("卡片已收到")) && !current.live.busy
        ? current
        : undefined;
    });
    expect(fx.getApiCallCount()).toBe(0);

    // hub.ts:984: saving a custom API provider as default clears mainBrain back to API mode
    expect(fx.hub.getSettingsView().blocks.model.value.mainBrain?.provider).toBe("acp:antigravity");
    const draft = await fx.hub.modelConfiguration.prepare({
      clientId: "test-client",
      name: "Local Test API",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:11434/v1",
    });
    const updatedDraft = await fx.hub.modelConfiguration.updateDraft({
      clientId: "test-client",
      draftId: draft.id,
      expectedRevision: draft.revision,
      provider: {
        ...draft.provider,
        authMode: "none",
        models: [{ id: "qwen3-test", name: "Qwen3 Test" }],
      },
      selectedModelIds: ["qwen3-test"],
      defaultModelId: "qwen3-test",
    });
    const saved = await fx.hub.modelConfiguration.save({
      clientId: "test-client",
      draftId: updatedDraft.id,
      expectedRevision: updatedDraft.revision,
      commandId: "cmd-save-default-api-1",
    });
    expect(saved.settings.blocks.model.value.defaultProvider).toBe(updatedDraft.provider.id);
    expect(saved.settings.blocks.model.value.defaultModel).toBe("qwen3-test");
    expect(saved.settings.blocks.model.value.mainBrain).toBeUndefined();
  });

  it("steers an active ACP turn with Message 2 (whenBusy:'steer') into ONE unified reply after User 2, carries BOTH inputEntryIds in originTurn, and includes per-turn timestamp + sender device", async () => {
    let turn1Started!: () => void;
    const waitTurn1Started = new Promise<void>((r) => { turn1Started = r; });
    const capturedOriginTurns: Array<{ conversationId: number; inputEntryIds: number[] }> = [];
    let steerDispatchBody: Record<string, unknown> | undefined;

    const fx = await createMainBrainHubFixture({
      onAcpTurn: async (turn) => {
        if (!turn.isSteer && turn.promptText.includes("第一句：查颜色")) {
          turn.emitText("最喜欢的颜色是靛蓝色。");
          turn1Started();
          return;
        }
        if (turn.isSteer && turn.promptText.includes("插句话：1+1")) {
          if (!turn.mcpUrl || !turn.mcpAuth) throw new Error("Missing MCP server");
          const res = await postMcp(turn.mcpUrl, turn.mcpAuth, {
            jsonrpc: "2.0",
            id: 77,
            method: "tools/call",
            params: { name: "kulo_dispatch", arguments: { goal: "顺便检查日志状态", target_device: "local", agent: "codex", read_only: true } },
          });
          steerDispatchBody = res.body;
          turn.emitText("\n\n顺便答：1+1 等于 2，也帮你派单啦。");
          turn.finish("end_turn");
          return;
        }
        turn.emitText("第三轮收到。");
        turn.finish("end_turn");
      },
    });

    const origDispatch = TicketDispatchService.prototype.dispatchTicketForModel;
    vi.spyOn(TicketDispatchService.prototype, "dispatchTicketForModel").mockImplementation(function (this: TicketDispatchService, params, ctx) {
      if (params.originTurn) capturedOriginTurns.push(structuredClone(params.originTurn));
      return origDispatch.call(this, params, ctx);
    });

    await fx.hub.sendUserMessage(
      "第一句：查颜色",
      {
        requestId: "req-steer-u1",
        source: { deviceId: "device-macbook", name: "Macbook", kind: "computer" },
      },
      context,
    );
    await waitTurn1Started;

    // Message 2 arrives while Message 1 is actively running (default whenBusy: "steer")
    await fx.hub.sendUserMessage(
      "插句话：1+1 等于几？顺便派 Codex 查日志",
      {
        requestId: "req-steer-u2",
        source: { deviceId: "device-macbook", name: "Macbook", kind: "computer" },
      },
      context,
    );

    const view = await waitFor(async () => {
      const current = await fx.hub.getTopicView("root", context);
      return current.messages.some((m) => m.role === "assistant" && m.text.includes("1+1 等于 2")) && !current.live.busy
        ? current
        : undefined;
    });

    // Strict UX invariant: [User 1, User 2, Single Unified Assistant Reply] — NEVER 2 assistant replies!
    expect(view.messages.map((m) => m.role)).toEqual(["user", "user", "assistant"]);
    expect(view.messages[2]?.text).toContain("最喜欢的颜色是靛蓝色。");
    expect(view.messages[2]?.text).toContain("1+1 等于 2");

    // originTurn.inputEntryIds covers BOTH User 1 and User 2!
    expect((steerDispatchBody?.result as { isError?: boolean } | undefined)?.isError).not.toBe(true);
    const user1Id = view.messages[0]!.id;
    const user2Id = view.messages[1]!.id;
    expect(capturedOriginTurns).toHaveLength(1);
    expect(capturedOriginTurns[0]?.inputEntryIds).toEqual(expect.arrayContaining([user1Id, user2Id]));

    // syncedThroughEntryId covers BOTH User 1 and User 2 so Turn 3 never replays User 2
    const mbDoc = await fx.hub.harness.snapshot(MainBrainStateDoc, context);
    expect(mbDoc?.sessions?.[String(view.conversationId)]?.syncedThroughEntryId).toBeGreaterThanOrEqual(user2Id);

    // Per-turn prompt headers contain second-precision local timestamp + sender device name
    const tsRe = /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \((?:Sun|Mon|Tue|Wed|Thu|Fri|Sat), UTC[+-]\d{2}:\d{2}\) \| 发消息设备: /m;
    expect(fx.seenPrompts[0]).toMatch(tsRe);
    expect(fx.seenPrompts[0]).toContain("发消息设备: Macbook (device-macbook)");
    expect(fx.seenPrompts[1]).toMatch(tsRe);
    expect(fx.seenPrompts[1]).toContain("发消息设备: Macbook (device-macbook)");

    // Turn 3 afterwards from iPhone uses the SAME stable systemPromptAppend (prompt-cache hit!), shows iPhone header, and does NOT replay User 2
    await fx.hub.sendUserMessage(
      "第三句测试缓存",
      {
        requestId: "req-steer-u3",
        source: { deviceId: "device-iphone", name: "iPhone", kind: "ios" },
      },
      context,
    );
    await waitFor(async () => {
      const current = await fx.hub.getTopicView("root", context);
      return current.messages.some((m) => m.role === "assistant" && m.text.includes("第三轮收到")) && !current.live.busy
        ? current
        : undefined;
    });
    expect(fx.seenPrompts[2]).toMatch(tsRe);
    expect(fx.seenPrompts[2]).toContain("发消息设备: iPhone (device-iphone)");
    expect(fx.seenPrompts[2]).not.toContain("插句话：1+1 等于几？");
    expect(fx.seenSystemPromptAppends.length).toBeGreaterThanOrEqual(2);
    expect(fx.seenSystemPromptAppends[0]).toBe(fx.seenSystemPromptAppends[1]);
    expect(fx.getApiCallCount()).toBe(0);
  });

  it("preserves single unified reply after User 2 even when operation:'steer' races with Turn 1 completion (carry-over fallback)", async () => {
    let releaseTurn1!: () => void;
    const waitRelease1 = new Promise<void>((r) => { releaseTurn1 = r; });
    let turn1Started!: () => void;
    const waitTurn1Started = new Promise<void>((r) => { turn1Started = r; });
    let acpCount = 0;

    const fx = await createMainBrainHubFixture({
      rejectSteer: true,
      onAcpTurn: async (turn) => {
        acpCount += 1;
        if (acpCount === 1) {
          turn1Started();
          await waitRelease1;
          turn.emitText("第一句完整答复。");
          turn.finish("end_turn");
        } else {
          turn.emitText("第二句补充答复。");
          turn.finish("end_turn");
        }
      },
    });

    await fx.hub.sendUserMessage("先发第一句", { requestId: "req-race-1" }, context);
    await waitTurn1Started;
    await fx.hub.sendUserMessage("紧接着插第二句", { requestId: "req-race-2" }, context);
    // Give the rejected steer attempt a tick before releasing Turn 1
    await new Promise((r) => setTimeout(r, 40));
    releaseTurn1();

    const view = await waitFor(async () => {
      const current = await fx.hub.getTopicView("root", context);
      return current.messages.some((m) => m.role === "assistant" && m.text.includes("第二句补充答复")) && !current.live.busy
        ? current
        : undefined;
    });

    // STILL [User 1, User 2, Single Unified Assistant Reply] — NEVER 2 assistant replies!
    expect(view.messages.map((m) => m.role)).toEqual(["user", "user", "assistant"]);
    expect(view.messages[2]?.text).toContain("第一句完整答复。");
    expect(view.messages[2]?.text).toContain("第二句补充答复。");
    expect(fx.getApiCallCount()).toBe(0);
  });

  it("renders external clients via externalClientDisplayName (never undefined), keeps systemPromptAppend prefix-cache stable, and preserves sender device + timestamp in delta replay", async () => {
    const envs: EnvNodeDescriptor[] = [
      {
        id: "device-mbp",
        name: "Macbook",
        kind: "remote",
        executionKind: "pi-env",
        online: true,
        platform: "darwin",
        arch: "arm64",
        rootDir: "/tmp/mbp",
        capabilities: ["external-agents"],
        connectedAt: 1,
        lastSeenAt: 1,
      },
    ];
    const clients: Record<string, ExternalClientConnection> = {
      "codex:device-mbp": { id: "codex:device-mbp", kind: "codex", envId: "device-mbp", models: [], updatedAt: 1 },
      "antigravity:device-mbp": { id: "antigravity:device-mbp", kind: "antigravity", envId: "device-mbp", models: [], updatedAt: 1 },
      "acp:device-mbp:custom": { id: "acp:device-mbp:custom", kind: "acp", envId: "device-mbp", label: "My Custom ACP", models: [], updatedAt: 1 },
      "acp:device-mbp:ref": { id: "acp:device-mbp:ref", kind: "acp", envId: "device-mbp", agentRef: "my-acp-ref", models: [], updatedAt: 1 },
    };

    const appendA = buildMainBrainSystemPromptAppend({
      agentName: "Kulo",
      nowMs: Date.UTC(2026, 0, 1, 8, 0, 0),
      sourceDeviceId: "device-mbp",
      envs,
      externalClients: clients,
    });
    const appendB = buildMainBrainSystemPromptAppend({
      agentName: "Kulo",
      nowMs: Date.UTC(2026, 11, 5, 23, 59, 59),
      sourceDeviceId: "device-iphone",
      envs,
      externalClients: clients,
    });

    // Prefix prompt-cache stability: identical across different timestamps & source devices!
    expect(appendA).toBe(appendB);
    expect(appendA).not.toContain("- 当前本地时间：");
    expect(appendA).not.toContain("- 当前发消息设备：");

    // External clients use externalClientDisplayName (never undefined!)
    expect(appendA).toContain("- Codex (id=codex:device-mbp, kind=codex, env=device-mbp)");
    expect(appendA).toContain("- Antigravity (id=antigravity:device-mbp, kind=antigravity, env=device-mbp)");
    expect(appendA).toContain("- My Custom ACP (id=acp:device-mbp:custom, kind=acp, env=device-mbp)");
    expect(appendA).toContain("- my-acp-ref (id=acp:device-mbp:ref, kind=acp, env=device-mbp)");
    expect(appendA).not.toContain("undefined");

    // Device name fallback from envs when only sourceDeviceId is given
    const formatted = formatMainBrainUserPrompt("帮我看下桌面", {
      receivedAt: Date.UTC(2026, 11, 4, 16, 56, 11),
      sourceDeviceId: "device-mbp",
      envs,
    });
    expect(formatted).toMatch(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \((?:Sun|Mon|Tue|Wed|Thu|Fri|Sat), UTC[+-]\d{2}:\d{2}\) \| 发消息设备: Macbook \(device-mbp\)\]\n帮我看下桌面$/);

    // Delta replay carries original user timestamp + sender device name from stored KuloUserEntry
    const fx = await createMainBrainHubFixture({
      enableMainBrain: false,
      onAcpTurn: (turn) => {
        turn.emitText("看到了来自 Macbook 的历史消息。");
        turn.finish("end_turn");
      },
    });
    await fx.hub.sendUserMessage(
      "API 阶段的一句话",
      {
        requestId: "req-delta-meta-1",
        source: { deviceId: "device-mbp", name: "Macbook", kind: "computer" },
      },
      context,
    );
    await waitFor(async () => {
      const current = await fx.hub.getTopicView("root", context);
      return current.messages.some((m) => m.role === "assistant" && m.text.includes("收到北极星")) && !current.live.busy
        ? current
        : undefined;
    });

    const beforeSwitch = fx.hub.getSettingsView();
    await fx.hub.updateSettingsBlock(
      "model",
      beforeSwitch.blocks.model.revision,
      {
        ...beforeSwitch.blocks.model.value,
        mainBrain: { provider: "acp:antigravity", modelId: "gemini-4-neon", thinkingLevel: "medium" },
      },
      context,
    );
    await fx.hub.sendUserMessage(
      "切换到主脑继续聊",
      {
        requestId: "req-delta-meta-2",
        source: { deviceId: "device-iphone", name: "iPhone", kind: "ios" },
      },
      context,
    );
    await waitFor(async () => {
      const current = await fx.hub.getTopicView("root", context);
      return current.messages.some((m) => m.role === "assistant" && m.text.includes("看到了来自 Macbook 的历史消息")) && !current.live.busy
        ? current
        : undefined;
    });

    expect(fx.seenPrompts).toHaveLength(1);
    expect(fx.seenPrompts[0]).toContain("<kulo_conversation_sync>");
    expect(fx.seenPrompts[0]).toMatch(/\[用户\] \[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \((?:Sun|Mon|Tue|Wed|Thu|Fri|Sat), UTC[+-]\d{2}:\d{2}\) \| 发消息设备: Macbook \(device-mbp\)\] API 阶段的一句话/);
    expect(fx.seenPrompts[0]).toContain("发消息设备: iPhone (device-iphone)");
  });

  it("forwards voice transcripts, inline text files, binary/oversized attachment metadata, inline images, and quoted replies to ACP Main Brain without leaking Hub disk paths", async () => {
    const fx = await createMainBrainHubFixture({
      enableLocalEnv: true,
      onAcpTurn: (turn) => {
        if (turn.promptText.includes("你看看你现在跑一个任务")) {
          turn.emitText("听到了你的语音，系统提示词很精简。");
        } else {
          turn.emitText("文件和图片以及引用我都看到了。");
        }
        turn.finish("end_turn");
      },
    });

    // Minimal valid WAV header (44 bytes) so uploads.saveUpload classifies it as kind:"audio"
    const wavBytes = Buffer.alloc(44);
    wavBytes.write("RIFF", 0);
    wavBytes.writeUInt32LE(36, 4);
    wavBytes.write("WAVEfmt ", 8);
    wavBytes.writeUInt32LE(16, 16);
    wavBytes.writeUInt16LE(1, 20);
    wavBytes.writeUInt16LE(1, 22);
    wavBytes.writeUInt32LE(16000, 24);
    wavBytes.writeUInt32LE(32000, 28);
    wavBytes.writeUInt16LE(2, 32);
    wavBytes.writeUInt16LE(16, 34);
    wavBytes.write("data", 36);
    wavBytes.writeUInt32LE(0, 40);

    const voiceAsset = fx.hub.uploads.saveUpload({
      name: "watch-voice-test.wav",
      mimeType: "audio/wav",
      bytes: wavBytes,
      ownerId: "local",
      presentation: "voice",
      recordedDuration: 10.4,
    });
    const transcribedVoice = fx.hub.uploads.saveTranscript(voiceAsset.id, {
      text: "你看看你现在跑一个任务会注入多少的上下文，有多少的系统提示词。",
      status: "ready",
    });

    // Voice-only message (empty content string!) from iPhone
    await fx.hub.sendUserMessage(
      "",
      {
        requestId: "req-voice-only-1",
        attachments: [transcribedVoice],
        source: { deviceId: "device-iphone", name: "iPhone", kind: "ios" },
      },
      context,
    );
    await waitFor(async () => {
      const current = await fx.hub.getTopicView("root", context);
      return current.messages.some((m) => m.role === "assistant" && m.text.includes("听到了你的语音")) && !current.live.busy
        ? current
        : undefined;
    });

    expect(fx.seenPrompts[0]).toContain("发消息设备: iPhone (device-iphone)");
    expect(fx.seenPrompts[0]).toContain("<kulo_attachments>");
    expect(fx.seenPrompts[0]).toContain(`id=${transcribedVoice.id}`);
    expect(fx.seenPrompts[0]).toContain("[语音消息]");
    expect(fx.seenPrompts[0]).toContain("<audio_transcript");
    expect(fx.seenPrompts[0]).toContain("你看看你现在跑一个任务会注入多少的上下文，有多少的系统提示词。");
    expect(fx.seenPrompts[0]).not.toContain("(请查看附件)");
    expect(fx.seenPrompts[0]).not.toContain(fx.hub.uploads.dir);

    // Mixed attachments: small text file (with secret that must be redacted) + binary PDF + small PNG + oversized PNG + replyTo
    const textAsset = fx.hub.uploads.saveUpload({
      name: "error.log",
      mimeType: "text/plain",
      bytes: Buffer.from("ERROR 502 upstream timeout\nOPENAI_API_KEY=sk-proj-secret1234567890abcdef\n", "utf8"),
      ownerId: "local",
    });
    const pdfAsset = fx.hub.uploads.saveUpload({
      name: "report.pdf",
      mimeType: "application/pdf",
      bytes: Buffer.from("%PDF-1.4\n%binary\n", "utf8"),
      ownerId: "local",
    });
    const smallPngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
      "base64",
    );
    const smallImgAsset = fx.hub.uploads.saveUpload({
      name: "ok.png",
      mimeType: "image/png",
      bytes: smallPngBytes,
      ownerId: "local",
    });
    const bigImgBytes = Buffer.concat([smallPngBytes, Buffer.alloc(3 * 1024 * 1024 + 1024)]);
    const bigImgAsset = fx.hub.uploads.saveUpload({
      name: "huge.png",
      mimeType: "image/png",
      bytes: bigImgBytes,
      ownerId: "local",
    });

    const beforeSecond = await fx.hub.getTopicView("root", context);
    const prevAssistant = beforeSecond.messages.find((m) => m.role === "assistant")!;

    await fx.hub.sendUserMessage(
      "帮我看看这些附件",
      {
        requestId: "req-mixed-att-2",
        attachments: [textAsset, pdfAsset, smallImgAsset, bigImgAsset],
        replyTo: { messageId: prevAssistant.id, role: "assistant", text: prevAssistant.text },
        source: { deviceId: "device-mbp", name: "Macbook", kind: "computer" },
      },
      context,
    );
    await waitFor(async () => {
      const current = await fx.hub.getTopicView("root", context);
      return current.messages.some((m) => m.role === "assistant" && m.text.includes("文件和图片以及引用我都看到了")) && !current.live.busy
        ? current
        : undefined;
    });

    const prompt2 = fx.seenPrompts[1]!;
    expect(prompt2).toContain(`【回复消息：assistant #${prevAssistant.id}】`);
    expect(prompt2).toContain("> 听到了你的语音，系统提示词很精简。");
    expect(prompt2).toContain(`<file_content id="${textAsset.id}" name="error.log">`);
    expect(prompt2).toContain("ERROR 502 upstream timeout");
    expect(prompt2).not.toContain("sk-proj-secret1234567890abcdef");
    expect(prompt2).toContain(`id=${pdfAsset.id}`);
    expect(prompt2).toContain("kulo_dispatch");
    expect(prompt2).toContain(`[图片 · 已附带视觉输入] id=${smallImgAsset.id}`);
    expect(prompt2).toContain(`[图片 · 未内联视觉输入（单张图片超过 3 MiB 内联上限）`);
    expect(prompt2).toContain(`id=${bigImgAsset.id}`);
    expect(prompt2).not.toContain(fx.hub.uploads.dir);

    // Only the small PNG is attached as an inline ACP image block; oversized PNG is skipped cleanly.
    const imageBlocks = fx.seenPromptBlocks[1]!.filter((b) => b.type === "image");
    expect(imageBlocks).toHaveLength(1);
    expect(imageBlocks[0]?.data).toBe(smallPngBytes.toString("base64"));
    expect(fx.getApiCallCount()).toBe(0);
  });

  it("preserves attachment-only voice messages and inline files in delta sync replay (API -> ACP switch)", async () => {
    const fx = await createMainBrainHubFixture({
      enableMainBrain: false,
      onAcpTurn: (turn) => {
        turn.emitText("我看到你之前在 API 模式下发的语音和日志文件了。");
        turn.finish("end_turn");
      },
    });

    const wavBytes = Buffer.alloc(44);
    wavBytes.write("RIFF", 0);
    wavBytes.writeUInt32LE(36, 4);
    wavBytes.write("WAVEfmt ", 8);
    wavBytes.writeUInt32LE(16, 16);
    wavBytes.writeUInt16LE(1, 20);
    wavBytes.writeUInt16LE(1, 22);
    wavBytes.writeUInt32LE(16000, 24);
    wavBytes.writeUInt32LE(32000, 28);
    wavBytes.writeUInt16LE(2, 32);
    wavBytes.writeUInt16LE(16, 34);
    wavBytes.write("data", 36);
    wavBytes.writeUInt32LE(0, 40);
    const voice = fx.hub.uploads.saveUpload({
      name: "api-voice.wav",
      mimeType: "audio/wav",
      bytes: wavBytes,
      ownerId: "local",
      presentation: "voice",
    });
    const transcribed = fx.hub.uploads.saveTranscript(voice.id, {
      text: "帮我记住明天上午十点开评审会。",
      status: "ready",
    });

    await fx.hub.sendUserMessage(
      "",
      {
        requestId: "req-api-voice-1",
        attachments: [transcribed],
        source: { deviceId: "device-iphone", name: "iPhone", kind: "ios" },
      },
      context,
    );
    await waitFor(async () => {
      const current = await fx.hub.getTopicView("root", context);
      return current.messages.some((m) => m.role === "assistant" && m.text.includes("收到北极星")) && !current.live.busy
        ? current
        : undefined;
    });

    const beforeSwitch = fx.hub.getSettingsView();
    await fx.hub.updateSettingsBlock(
      "model",
      beforeSwitch.blocks.model.revision,
      {
        ...beforeSwitch.blocks.model.value,
        mainBrain: { provider: "acp:antigravity", modelId: "gemini-4-neon", thinkingLevel: "medium" },
      },
      context,
    );

    await fx.hub.sendUserMessage("刚刚我语音里说了什么？", { requestId: "req-acp-followup-1" }, context);
    await waitFor(async () => {
      const current = await fx.hub.getTopicView("root", context);
      return current.messages.some((m) => m.role === "assistant" && m.text.includes("语音和日志文件")) && !current.live.busy
        ? current
        : undefined;
    });

    expect(fx.seenPrompts).toHaveLength(1);
    expect(fx.seenPrompts[0]).toContain("<kulo_conversation_sync>");
    expect(fx.seenPrompts[0]).toContain("发消息设备: iPhone (device-iphone)");
    expect(fx.seenPrompts[0]).toContain("帮我记住明天上午十点开评审会。");
    expect(fx.seenPrompts[0]).toContain(`id=${transcribed.id}`);
  });

  it("advances syncedThroughEntryId on mid-turn abort so follow-up replays only [KULO_TURN_ABORTED] without duplicating input, supports retrying voice-only messages, and surfaces empty ACP responses as failures", async () => {
    let turnIndex = 0;
    let firstTurnStreaming!: () => void;
    const waitFirstStreaming = new Promise<void>((r) => { firstTurnStreaming = r; });

    const fx = await createMainBrainHubFixture({
      onAcpTurn: (turn) => {
        turnIndex += 1;
        if (turnIndex === 1) {
          turn.emitText("前半段回复...");
          firstTurnStreaming();
          turn.onCancel(() => {
            turn.finish("cancelled");
          });
          return;
        }
        if (turnIndex === 2) {
          turn.emitText("重试语音成功，已收到你的问题。");
          turn.finish("end_turn");
          return;
        }
        if (turnIndex === 3) {
          turn.emitText("这是后续新消息的回复。");
          turn.finish("end_turn");
          return;
        }
        // Turn 4: abnormal empty completion with stopReason: "end_turn"
        turn.finish("end_turn");
      },
    });

    const wavBytes = Buffer.alloc(44);
    wavBytes.write("RIFF", 0);
    wavBytes.writeUInt32LE(36, 4);
    wavBytes.write("WAVEfmt ", 8);
    wavBytes.writeUInt32LE(16, 16);
    wavBytes.writeUInt16LE(1, 20);
    wavBytes.writeUInt16LE(1, 22);
    wavBytes.writeUInt32LE(16000, 24);
    wavBytes.writeUInt32LE(32000, 28);
    wavBytes.writeUInt16LE(2, 32);
    wavBytes.writeUInt16LE(16, 34);
    wavBytes.write("data", 36);
    wavBytes.writeUInt32LE(0, 40);
    const voice = fx.hub.uploads.saveUpload({
      name: "abort-voice.wav",
      mimeType: "audio/wav",
      bytes: wavBytes,
      ownerId: "local",
      presentation: "voice",
    });
    const transcribed = fx.hub.uploads.saveTranscript(voice.id, {
      text: "测试中止后重试的语音内容",
      status: "ready",
    });

    // Turn 1: voice-only message from iPhone, aborted mid-stream
    await fx.hub.sendUserMessage(
      "",
      {
        requestId: "req-abort-voice-1",
        attachments: [transcribed],
        source: { deviceId: "device-iphone", name: "iPhone", kind: "ios" },
      },
      context,
    );
    await waitFirstStreaming;

    await fx.hub.abortForegroundTurn("root", context, undefined, undefined, {
      deviceId: "device-iphone",
      name: "iPhone",
      kind: "ios",
    });

    const afterAbortView = await waitFor(async () => {
      const current = await fx.hub.getTopicView("root", context);
      return !current.live.busy && current.messages.some((m) => m.role === "system_note" && m.text.includes("已停止回复"))
        ? current
        : undefined;
    });
    const voiceEntryId = afterAbortView.messages.find((m) => m.role === "user")!.id;
    const bindingAfterAbort = (await fx.hub.harness.snapshot(MainBrainStateDoc, context))?.sessions?.[String(afterAbortView.conversationId)];
    expect(bindingAfterAbort?.sessionId).toMatch(/^acp-sess-/);
    expect(bindingAfterAbort?.syncedThroughEntryId).toBeGreaterThanOrEqual(voiceEntryId);

    // Turn 2: Explicit retry of the aborted voice-only entry re-delivers its full transcript + [KULO_TURN_ABORTED]
    const retried = await fx.hub.retryTurn("root", "req-retry-voice-1", context);
    expect(retried).toEqual({ retried: true });
    await waitFor(async () => {
      const current = await fx.hub.getTopicView("root", context);
      return current.messages.some((m) => m.role === "assistant" && m.text.includes("重试语音成功")) && !current.live.busy
        ? current
        : undefined;
    });
    expect(fx.seenPrompts[1]).toContain("[KULO_TURN_ABORTED]");
    expect(fx.seenPrompts[1]).toContain("测试中止后重试的语音内容");
    expect(fx.seenPrompts[1]).toContain(`id=${transcribed.id}`);
    // Voice entry was NOT duplicated inside <kulo_conversation_sync> because syncedThroughEntryId advanced on abort
    const syncSection = fx.seenPrompts[1]!.match(/<kulo_conversation_sync>[\s\S]*?<\/kulo_conversation_sync>/)?.[0] ?? "";
    expect(syncSection).toContain("[KULO_TURN_ABORTED]");
    expect(syncSection).not.toContain("测试中止后重试的语音内容");

    // Turn 3: Follow-up message verifies system prompt contains the lifecycle note and does not re-replay abort
    await fx.hub.sendUserMessage("hey bro", { requestId: "req-followup-3" }, context);
    await waitFor(async () => {
      const current = await fx.hub.getTopicView("root", context);
      return current.messages.some((m) => m.role === "assistant" && m.text.includes("这是后续新消息的回复")) && !current.live.busy
        ? current
        : undefined;
    });
    expect(fx.seenPrompts[2]).not.toContain("[KULO_TURN_ABORTED]");
    expect(fx.seenSystemPromptAppends[0]).toContain("server restart");

    // Turn 4: Empty ACP completion surfaces a recoverable runFailure instead of silently succeeding
    const beforeEmptySync = (await fx.hub.harness.snapshot(MainBrainStateDoc, context))?.sessions?.[String(afterAbortView.conversationId)]?.syncedThroughEntryId;
    await fx.hub.sendUserMessage("会空回复的消息", { requestId: "req-empty-4" }, context);
    const emptyFailureView = await waitFor(async () => {
      const current = await fx.hub.getTopicView("root", context);
      return !current.live.busy && current.live.runFailure ? current : undefined;
    });
    expect(emptyFailureView.live.runFailure?.detail).toContain("Antigravity");
    const afterEmptySync = (await fx.hub.harness.snapshot(MainBrainStateDoc, context))?.sessions?.[String(afterAbortView.conversationId)]?.syncedThroughEntryId;
    expect(afterEmptySync).toBe(beforeEmptySync);
    expect(fx.getApiCallCount()).toBe(0);
  });

  it("delivers only [KULO_TURN_ABORTED] on direct follow-up after aborting a voice turn (no duplicate voice replay) and forwards attachments on steered turns", async () => {
    let call = 0;
    let firstRunning!: () => void;
    const waitFirstRunning = new Promise<void>((r) => { firstRunning = r; });
    let secondRunning!: () => void;
    const waitSecondRunning = new Promise<void>((r) => { secondRunning = r; });

    const fx = await createMainBrainHubFixture({
      onAcpTurn: (turn) => {
        call += 1;
        if (call === 1) {
          turn.emitText("准备回答语音...");
          firstRunning();
          turn.onCancel(() => turn.finish("cancelled"));
          return;
        }
        if (call === 2 && !turn.isSteer) {
          turn.emitText("收到 hey bro，");
          secondRunning();
          return;
        }
        if (turn.isSteer) {
          turn.emitText("也看到你插话发来的日志附件了。");
          turn.finish("end_turn");
          return;
        }
        turn.emitText("done");
        turn.finish("end_turn");
      },
    });

    const wavBytes = Buffer.alloc(44);
    wavBytes.write("RIFF", 0);
    wavBytes.writeUInt32LE(36, 4);
    wavBytes.write("WAVEfmt ", 8);
    wavBytes.writeUInt32LE(16, 16);
    wavBytes.writeUInt16LE(1, 20);
    wavBytes.writeUInt16LE(1, 22);
    wavBytes.writeUInt32LE(16000, 24);
    wavBytes.writeUInt32LE(32000, 28);
    wavBytes.writeUInt16LE(2, 32);
    wavBytes.writeUInt16LE(16, 34);
    wavBytes.write("data", 36);
    wavBytes.writeUInt32LE(0, 40);
    const voice = fx.hub.uploads.saveUpload({
      name: "aborted-once.wav",
      mimeType: "audio/wav",
      bytes: wavBytes,
      ownerId: "local",
      presentation: "voice",
    });
    const transcribed = fx.hub.uploads.saveTranscript(voice.id, {
      text: "中午发的那条被主动停止的语音",
      status: "ready",
    });

    // 1) Voice turn starts, then gets aborted by iPhone
    await fx.hub.sendUserMessage(
      "",
      {
        requestId: "req-abort-direct-1",
        attachments: [transcribed],
        source: { deviceId: "device-iphone", name: "iPhone", kind: "ios" },
      },
      context,
    );
    await waitFirstRunning;
    await fx.hub.abortForegroundTurn("root", context, undefined, undefined, {
      deviceId: "device-iphone",
      name: "iPhone",
      kind: "ios",
    });

    // 2) Hours later, Macbook sends "hey bro" directly (no retry)
    await fx.hub.sendUserMessage(
      "hey bro",
      {
        requestId: "req-abort-direct-2",
        source: { deviceId: "device-mbp", name: "Macbook", kind: "computer" },
      },
      context,
    );
    await waitSecondRunning;

    // 3) While Turn 2 is active, user steers with a text file attachment
    const steerLog = fx.hub.uploads.saveUpload({
      name: "steer.txt",
      mimeType: "text/plain",
      bytes: Buffer.from("STEER_FILE_CONTENT_MARKER=42", "utf8"),
      ownerId: "local",
    });
    await fx.hub.sendUserMessage(
      "",
      {
        requestId: "req-steer-file-3",
        attachments: [steerLog],
        source: { deviceId: "device-mbp", name: "Macbook", kind: "computer" },
      },
      context,
    );

    await waitFor(async () => {
      const current = await fx.hub.getTopicView("root", context);
      return current.messages.some((m) => m.role === "assistant" && m.text.includes("插话发来的日志附件")) && !current.live.busy
        ? current
        : undefined;
    });

    // Follow-up prompt carries [KULO_TURN_ABORTED] with iPhone source and does NOT duplicate the already-submitted voice entry
    expect(fx.seenPrompts[1]).toContain("[KULO_TURN_ABORTED]");
    expect(fx.seenPrompts[1]).toContain("iPhone");
    expect(fx.seenPrompts[1]).not.toContain("中午发的那条被主动停止的语音");
    expect(fx.seenPrompts[1]).toContain("hey bro");

    // Steered attachment-only prompt carries inline file content + id (never bare "(请查看附件)")
    expect(fx.seenPrompts[2]).toContain("<kulo_attachments>");
    expect(fx.seenPrompts[2]).toContain(`id=${steerLog.id}`);
    expect(fx.seenPrompts[2]).toContain("STEER_FILE_CONTENT_MARKER=42");
    expect(fx.seenPrompts[2]).not.toContain("(请查看附件)");
    expect(fx.getApiCallCount()).toBe(0);
  });

  it("W1.1: keeps busy true until AssistantEntry commits (zero blank flash, accurate lastMessagePreview, zero false->true steer bounce) and clears busy on empty text or commit rejection", async () => {
    // 1) Normal turn: no busy:false frame precedes AssistantEntry, and KuloStateDoc lastMessagePreview persists assistant text
    const normalFrames: Array<{ busy: boolean; assistantCount: number }> = [];
    const fx = await createMainBrainHubFixture({
      onAcpTurn: async (turn) => {
        turn.emitText("这是无缝提交后的主脑回复预览。");
        await new Promise((r) => setTimeout(r, 40));
        turn.finish("end_turn");
      },
    });
    cleanups.push(
      fx.hub.subscribe({
        onTopicView: (_topicId, messages, live) => {
          normalFrames.push({
            busy: live.busy,
            assistantCount: messages.filter((m) => m.role === "assistant").length,
          });
        },
      }),
    );

    await fx.hub.sendUserMessage("第一条用户提问不应占住预览", { requestId: "req-w11-normal" }, context);
    await waitFor(async () => {
      const view = await fx.hub.getTopicView("root", context);
      return !view.live.busy && view.messages.some((m) => m.role === "assistant" && m.text.includes("无缝提交后的主脑回复预览"))
        ? view
        : undefined;
    });

    const firstBusyIdx = normalFrames.findIndex((f) => f.busy);
    expect(firstBusyIdx).toBeGreaterThanOrEqual(0);
    const postStartFrames = normalFrames.slice(firstBusyIdx);
    expect(postStartFrames.some((f) => !f.busy && f.assistantCount === 0)).toBe(false);
    expect(postStartFrames.at(-1)).toEqual({ busy: false, assistantCount: 1 });

    const previewTopic = await waitFor(async () => {
      const state = await fx.hub.harness.snapshot(KuloStateDoc, context);
      return state?.topics?.root?.lastMessagePreview?.includes("无缝提交后的主脑回复预览") ? state.topics.root : undefined;
    });
    expect(previewTopic.lastMessagePreview).toContain("无缝提交后的主脑回复预览");

    // 2) Deferred steer: zero busy false->true bounce between Turn 1 completion and Turn 2 continuation
    let releaseTurn1!: () => void;
    const waitRelease1 = new Promise<void>((r) => { releaseTurn1 = r; });
    let turn1Started!: () => void;
    const waitTurn1Started = new Promise<void>((r) => { turn1Started = r; });
    let steerTurnCount = 0;
    const steerFrames: Array<{ busy: boolean; assistantCount: number }> = [];
    const fxSteer = await createMainBrainHubFixture({
      rejectSteer: true,
      onAcpTurn: async (turn) => {
        steerTurnCount += 1;
        if (steerTurnCount === 1) {
          turn1Started();
          await waitRelease1;
          turn.emitText("前半段结论。");
          turn.finish("end_turn");
        } else {
          turn.emitText("后半段补充。");
          turn.finish("end_turn");
        }
      },
    });
    cleanups.push(
      fxSteer.hub.subscribe({
        onTopicView: (_topicId, messages, live) => {
          steerFrames.push({
            busy: live.busy,
            assistantCount: messages.filter((m) => m.role === "assistant").length,
          });
        },
      }),
    );

    await fxSteer.hub.sendUserMessage("第一句", { requestId: "req-w11-s1" }, context);
    await waitTurn1Started;
    await fxSteer.hub.sendUserMessage("插第二句", { requestId: "req-w11-s2" }, context);
    await new Promise((r) => setTimeout(r, 40));
    releaseTurn1();

    await waitFor(async () => {
      const view = await fxSteer.hub.getTopicView("root", context);
      return !view.live.busy && view.messages.some((m) => m.role === "assistant" && m.text.includes("后半段补充"))
        ? view
        : undefined;
    });

    const steerStartIdx = steerFrames.findIndex((f) => f.busy);
    expect(steerStartIdx).toBeGreaterThanOrEqual(0);
    let sawFalseAfterStart = false;
    let bouncedBackToTrue = false;
    for (const frame of steerFrames.slice(steerStartIdx)) {
      if (!frame.busy) sawFalseAfterStart = true;
      else if (sawFalseAfterStart) bouncedBackToTrue = true;
    }
    expect(sawFalseAfterStart).toBe(true);
    expect(bouncedBackToTrue).toBe(false);

    // 3) Empty-text completion and commitAssistantText rejection BOTH clear busy (never wedge true)
    let edgeTurn = 0;
    const fxEdge = await createMainBrainHubFixture({
      onAcpTurn: (turn) => {
        edgeTurn += 1;
        if (edgeTurn === 1) {
          turn.finish("end_turn"); // empty text!
        } else {
          turn.emitText("准备写入但存储失败");
          turn.finish("end_turn");
        }
      },
    });

    await fxEdge.hub.sendUserMessage("测试空文本", { requestId: "req-w11-empty" }, context);
    const emptyView = await waitFor(async () => {
      const view = await fxEdge.hub.getTopicView("root", context);
      return !view.live.busy && view.live.runFailure ? view : undefined;
    });
    expect(emptyView.live.busy).toBe(false);
    expect(emptyView.live.runFailure?.reason).toBe("main_brain");

    let commitRejectCount = 0;
    const origConv = fxEdge.hub.harness.conversation.bind(fxEdge.hub.harness);
    const convSpy = vi.spyOn(fxEdge.hub.harness, "conversation").mockImplementation(async (id, ctx) => {
      const conv = await origConv(id, ctx);
      if (!conv) return conv;
      const origSubmit = conv.submit.bind(conv);
      return new Proxy(conv, {
        get(target, prop) {
          if (prop === "submit") {
            return (first: unknown, second?: unknown) => {
              const draft = (second && typeof second === "object" && "type" in second ? second : first) as {
                type?: string;
                entry?: { kind?: string };
              };
              if (draft?.type === "write" && draft.entry?.kind === AssistantEntry.kind) {
                commitRejectCount += 1;
                return Promise.reject(new Error("simulated commit storage failure"));
              }
              return origSubmit(first as never, second as never);
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    });

    await fxEdge.hub.sendUserMessage("测试写入失败清理 busy", { requestId: "req-w11-commit-err" }, context);
    const commitFailView = await waitFor(async () => {
      const view = await fxEdge.hub.getTopicView("root", context);
      return !view.live.busy && commitRejectCount > 0 && view.live.runFailure ? view : undefined;
    });
    convSpy.mockRestore();
    expect(commitRejectCount).toBe(1);
    expect(commitFailView.live.busy).toBe(false);
    expect(commitFailView.live.runFailure?.reason).toBe("main_brain");
    expect(fxEdge.getApiCallCount()).toBe(0);
  });

  it("W1.2: handles all 5 main_brain* protocol error reasons without >180-char truncation and localizes main-brain fallback in ZH/EN", async () => {
    const longGuidance =
      "Antigravity subscription quota is temporarily exhausted and Kulo did not spend your paid API key sk-secret1234567890abcdef. " +
      "Available alternatives: Other online Antigravity devices: Mac Studio; Connected external clients: Codex (Local Mac); Configured API provider: openai/gpt-5.4. " +
      "Wait for quota refresh or switch models in Settings -> Models.";
    expect(longGuidance.length).toBeGreaterThan(180);

    const cases = [
      { reason: "main_brain_quota", kind: "quota", retryable: true },
      { reason: "main_brain_offline", kind: "gateway_unavailable", retryable: true },
      { reason: "main_brain_auth", kind: "auth", retryable: true },
      { reason: "main_brain_isolation", kind: "forbidden", retryable: false },
      { reason: "main_brain", kind: "unknown", retryable: true },
    ] as const;

    for (const c of cases) {
      const desc = describeKuloError({ reason: c.reason, detail: longGuidance });
      expect(desc.kind, c.reason).toBe(c.kind);
      expect(desc.retryable, c.reason).toBe(c.retryable);
      expect(desc.suggestModelSettings, c.reason).toBe(true);
      expect(desc.hint.length, c.reason).toBeGreaterThan(180);
      expect(desc.hint, c.reason).toContain("Settings -> Models");
      expect(desc.hint, c.reason).not.toContain("sk-secret1234567890abcdef");
      expect(desc.rawDetail, c.reason).toBeUndefined();
    }
    const withExtraRaw = describeKuloError({
      reason: "main_brain_offline",
      detail: "Antigravity is offline.",
      rawMessage: "ECONNREFUSED Bearer tok_secret9876543210",
    });
    expect(withExtraRaw.rawDetail).toContain("ECONNREFUSED");
    expect(withExtraRaw.rawDetail).not.toContain("tok_secret9876543210");
    expect(withExtraRaw.rawDetail).not.toContain("main_brain_offline");

    // Bilingual fixed & local-model fallback prompts
    const enFixed = fixedMainBrainFallbackMessage("quota_exhausted", "Configured API provider: openai/gpt-5", "en");
    expect(enFixed).toContain("subscription quota is temporarily exhausted");
    expect(enFixed).toContain("did not automatically switch to your paid API");
    expect(enFixed).toContain("Available alternatives: Configured API provider: openai/gpt-5.");

    const zhFixed = fixedMainBrainFallbackMessage("isolation_failed", undefined, "zh");
    expect(zhFixed).toContain("未通过隔离校验");

    const localComplete = vi.fn().mockResolvedValue("Antigravity is offline right now, and I did not spend your paid API quota.");
    const enLocal = await generateMainBrainFallback({
      error: new Error("no_online_antigravity"),
      userMessage: "Check weather",
      language: "en-US",
      alternatives: {
        otherOnlineAntigravityDevices: ["Mac Studio"],
        otherExternalClients: ["Codex (Local Mac)"],
        apiProviderLabel: "openai/gpt-5",
      },
      ambientModel: {
        status: async () => ({ mode: "local-managed", engine: "omlx", modelId: "qwen3-4b", running: true, revision: 1 }),
        completeDedicatedBackgroundJson: localComplete,
      },
    });
    expect(enLocal.reason).toBe("main_brain_offline");
    expect(enLocal.usedLocalModel).toBe(true);
    expect(localComplete).toHaveBeenCalledTimes(1);
    const localArg = localComplete.mock.calls[0]?.[0];
    expect(localArg.localOnly).toBe(true);
    expect(localArg.systemPrompt).toContain("plain English text only");
    expect(localArg.userContent).toContain("Other online Antigravity devices: Mac Studio");
  });

  it("W1.3: normalizes ACP live tool names (zero mcp_kulo-brain_* leak), replaces completed tools, and clears activeTools once text streams", async () => {
    let releaseDispatch!: () => void;
    const waitDispatch = new Promise<void>((r) => { releaseDispatch = r; });
    let releaseText!: () => void;
    const waitText = new Promise<void>((r) => { releaseText = r; });

    const fx = await createMainBrainHubFixture({
      onAcpTurn: async (turn) => {
        turn.emitTool("Run mcp_kulo-brain_kulo_memory");
        await waitDispatch;
        turn.emitTool("Run mcp_kulo-brain_kulo_dispatch");
        await waitText;
        turn.emitText("工具执行完啦，开始正文回复。");
        await new Promise((r) => setTimeout(r, 80));
        turn.finish("end_turn");
      },
    });

    await fx.hub.sendUserMessage("帮我查记忆再派单", { requestId: "req-w13-tools" }, context);

    const memView = await waitFor(async () => {
      const view = await fx.hub.getTopicView("root", context);
      return view.live.activeTools.length > 0 ? view : undefined;
    });
    expect(memView.live.activeTools).toHaveLength(1);
    expect(memView.live.activeTools[0]?.name).toBe("kulo_memory");
    expect(memView.live.activeTools[0]?.actionMeta).toEqual({
      category: "other",
      labelKey: "memory_access",
      status: "running",
    });
    expect(JSON.stringify(memView.live)).not.toContain("mcp_kulo-brain_");

    releaseDispatch();
    const dispatchView = await waitFor(async () => {
      const view = await fx.hub.getTopicView("root", context);
      return view.live.activeTools.some((t) => t.name === "kulo_dispatch") ? view : undefined;
    });
    // Completed kulo_memory was replaced — not left stuck running alongside kulo_dispatch!
    expect(dispatchView.live.activeTools).toHaveLength(1);
    expect(dispatchView.live.activeTools[0]?.actionMeta?.labelKey).toBe("kulo_dispatch");

    releaseText();
    const streamingView = await waitFor(async () => {
      const view = await fx.hub.getTopicView("root", context);
      return view.live.streamingText?.includes("开始正文回复") || view.messages.some((m) => m.role === "assistant")
        ? view
        : undefined;
    });
    expect(streamingView.live.activeTools).toEqual([]);
    expect(fx.getApiCallCount()).toBe(0);
  });

  it("W1.4: titles ACP draft topics via local-managed ambient model with 0 cloud calls, and cancels cleanly when kulo-provider or no local model is running", async () => {
    // Start a real loopback HTTP server simulating a local-managed oMLX/Ollama server.
    let loopbackCompletions = 0;
    const server = http.createServer((req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "qwen3-4b-local" }] }));
        return;
      }
      if (req.url === "/v1/chat/completions") {
        loopbackCompletions += 1;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: '{"title":"本地零花销路由排查"}' } }] }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

    // Case A: local-managed ambient model running -> auto-titles ACP draft topic with 0 cloud API calls
    const fxLocal = await createMainBrainHubFixture({
      onAcpTurn: (turn) => {
        turn.emitText("我们可以先检查一下主路由器的 DNS 和 DHCP 设置。");
        turn.finish("end_turn");
      },
    });
    await fxLocal.hub.harness.commit(async (tx) => {
      const assistantDoc = await tx.doc((await import("../packages/hub/src/assistant-state.js")).AssistantDoc);
      assistantDoc.backgroundModel = {
        mode: "local-managed",
        engine: "omlx",
        modelId: "qwen3-4b-local",
        port,
        revision: 1,
      };
    }, context);
    await fxLocal.hub.ambientModel.start();

    const topicLocal = await fxLocal.hub.createTopic(undefined, context);
    await fxLocal.hub.sendUserMessage("帮我排查家里主路由器的 DNS 异常问题", { topicId: topicLocal.id, requestId: "req-w14-local" }, context);
    await waitFor(async () => {
      const topics = await fxLocal.hub.listTopics(context);
      return topics.find((t) => t.id === topicLocal.id)?.title === "本地零花销路由排查" ? true : undefined;
    });
    expect(loopbackCompletions).toBe(1);
    expect(fxLocal.getApiCallCount()).toBe(0);
    const localState = await fxLocal.hub.harness.snapshot(KuloStateDoc, context);
    expect(localState?.topicTitles?.[topicLocal.id]).toMatchObject({ status: "done", localOnly: true });

    // Case B: cfg.mode === "kulo-provider" (paid/cloud provider) -> localOnly cancels cleanly with 0 cloud API calls!
    const fxCloudProvider = await createMainBrainHubFixture({
      onAcpTurn: (turn) => {
        turn.emitText("先看看防火墙规则和端口映射。");
        turn.finish("end_turn");
      },
    });
    const { AssistantDoc } = await import("../packages/hub/src/assistant-state.js");
    await fxCloudProvider.hub.harness.commit(async (tx) => {
      const assistantDoc = await tx.doc(AssistantDoc);
      assistantDoc.backgroundModel = {
        mode: "kulo-provider",
        providerId: "openai",
        modelId: "hub-model",
        revision: 1,
      };
    }, context);
    // Sanity check: direct localOnly:true call on AmbientModelService rejects kulo-provider with zero cloud spend.
    const directLocalOnly = await fxCloudProvider.hub.ambientModel.completeDedicatedBackgroundJson({
      systemPrompt: "title",
      userContent: "test",
      localOnly: true,
    });
    expect(directLocalOnly).toBeUndefined();
    expect(fxCloudProvider.getApiCallCount()).toBe(0);

    const topicCloud = await fxCloudProvider.hub.createTopic(undefined, context);
    await fxCloudProvider.hub.sendUserMessage("帮我排查公司防火墙端口映射异常", { topicId: topicCloud.id, requestId: "req-w14-cloud" }, context);
    await waitFor(async () => {
      const state = await fxCloudProvider.hub.harness.snapshot(KuloStateDoc, context);
      return state?.topicTitles?.[topicCloud.id]?.status === "cancelled" ? state : undefined;
    });
    expect(fxCloudProvider.getApiCallCount()).toBe(0);
    const cloudTopics = await fxCloudProvider.hub.listTopics(context);
    expect(cloudTopics.find((t) => t.id === topicCloud.id)?.title).toBe("帮我排查公司防火墙端口映射异常");
    const cloudJob = (await fxCloudProvider.hub.harness.snapshot(KuloStateDoc, context))?.topicTitles?.[topicCloud.id];
    expect(cloudJob?.localOnly).toBe(true);
    expect(cloudJob?.conversationId).toBeUndefined();

    // Case C: default auto mode (no local model running) -> cancels cleanly with 0 cloud API calls!
    const fxAuto = await createMainBrainHubFixture({
      onAcpTurn: (turn) => {
        turn.emitText("建议先检查日志轮转配置。");
        turn.finish("end_turn");
      },
    });
    const topicAuto = await fxAuto.hub.createTopic(undefined, context);
    await fxAuto.hub.sendUserMessage("帮我看看服务器日志轮转为什么没生效", { topicId: topicAuto.id, requestId: "req-w14-auto" }, context);
    await waitFor(async () => {
      const state = await fxAuto.hub.harness.snapshot(KuloStateDoc, context);
      return state?.topicTitles?.[topicAuto.id]?.status === "cancelled" ? state : undefined;
    });
    expect(fxAuto.getApiCallCount()).toBe(0);
  });

  it("W4.1: includes compact workspaceDir, <=80-char localized whenToUse, and propagates ctx.language in Main Brain system prompt within budget", () => {
    const longWhen = "Use this specialist agent whenever you need deep repository-wide refactoring, multi-file migrations, or automated test diagnostics across monorepo packages.";
    const projects: ProjectView[] = [
      {
        id: "proj-moco",
        name: "Kulo Monorepo",
        deviceId: "device-mbp",
        workspaceDir: "/Users/owner/work/kulo-monorepo",
        directoryId: "dir-1",
        revision: 1,
        grantRevision: 1,
        notes: "",
        createdAt: 1,
        updatedAt: 1,
        availability: "ready",
        deviceName: "Macbook",
      },
    ];
    const roles: Record<string, RolePreset> = {
      codex: {
        id: "codex",
        label: "Codex Worker",
        whenToUse: longWhen,
        prompt: "Work carefully.",
        enabled: true,
        readOnly: true,
        external: { kind: "codex", envId: "device-mbp", verifiedAt: 1 },
      },
    };

    const enPrompt = buildMainBrainSystemPromptAppend({
      agentName: "Kulo",
      language: "en",
      projects,
      roles: { ...roles, scout: defaultRolePresets("zh-CN").scout! },
      identityDocuments: [{ file: "SOUL.md", text: "Always stay calm; never leak sk-identitysecret1234567890." }],
      redact: (text) => text.replace(/custom-vault-secret/g, "[REDACTED]"),
    });
    expect(enPrompt).toContain("# Dynamic Runtime Context (Kulo Main Brain)");
    expect(enPrompt).toContain("Default to English");
    expect(enPrompt).toContain("server restart");
    expect(enPrompt).toContain("workspace=/Users/owner/work/kulo-monorepo");
    expect(enPrompt).toContain(", read-only) — when: ");
    expect(enPrompt).toContain("Scout (id=scout,");
    expect(enPrompt).not.toContain("侦察");
    expect(enPrompt).not.toContain("sk-identitysecret1234567890");
    const enWhenLine = enPrompt.split("\n").find((line) => line.includes("Codex Worker"))!;
    const enWhenText = enWhenLine.split(" — when: ")[1]!;
    expect(Array.from(enWhenText).length).toBeLessThanOrEqual(80);
    expect(enWhenText.endsWith("…")).toBe(true);
    expect(enPrompt.length).toBeLessThan(32_000);

    const zhPrompt = buildMainBrainSystemPromptAppend({
      agentName: "Kulo",
      language: "zh",
      projects,
      roles,
    });
    expect(zhPrompt).toContain("# 动态运行上下文（Kulo 主脑）");
    expect(zhPrompt).toContain("默认使用中文回复");
    expect(zhPrompt).toContain("workspace=/Users/owner/work/kulo-monorepo");
    expect(zhPrompt).toContain("，只读) — 适用：");
    const zhWhenLine = zhPrompt.split("\n").find((line) => line.includes("Codex Worker"))!;
    const zhWhenText = zhWhenLine.split(" — 适用：")[1]!;
    expect(Array.from(zhWhenText).length).toBeLessThanOrEqual(80);
    expect(zhPrompt.length).toBeLessThan(32_000);
  });
});
