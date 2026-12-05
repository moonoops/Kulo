import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { AssistantEntry } from "@earendil-works/pi-durable";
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
import { extractAgentDispatchIntent } from "../packages/hub/src/agent-routing.js";
import { AssistantDoc } from "../packages/hub/src/assistant-state.js";
import { MainBrainStateDoc } from "../packages/hub/src/main-brain-acp-runner.js";
import { buildMainBrainDeltaContext, mergeMainBrainLiveOverlay } from "../packages/hub/src/main-brain-delta-sync.js";
import { generateMainBrainFallback } from "../packages/hub/src/main-brain-fallback.js";
import { buildContextOnlyWriteEntry, shouldSubmitAsContextOnlyWrite } from "../packages/hub/src/main-brain-wake-gate.js";
import { buildMainBrainSystemPromptAppend } from "../packages/hub/src/prompts/main-brain-acp.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { CoordinatorEventEntry, KuloStateDoc } from "../packages/hub/src/state.js";
import { buildLiveToolActionMeta, finalizeToolActionMeta } from "../packages/hub/src/tool-step-summary.js";
import { resolveLiveWaitStatus, resolveToolActionLabel } from "../packages/web/src/features/chat/live-status.js";
import { describeLocalizedKuloError } from "../packages/web/src/kulo-error.js";
import { setLanguage } from "../packages/web/src/kulo-i18n.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import { openTestHub } from "./helpers/secure-hub.js";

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
  setLanguage("zh");
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function waitFor<T>(fn: () => Promise<T | undefined> | T | undefined, timeoutMs = 6_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val !== undefined) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for daily-quality eval condition");
}

interface EvalAcpTurn {
  promptText: string;
  isSteer: boolean;
  emitText: (text: string) => void;
  finish: (stopReason?: string) => void;
  onCancel: (fn: () => void) => void;
}

async function openEvalHub(options: { rejectSteer?: boolean; onAcpTurn: (turn: EvalAcpTurn) => void | Promise<void> }) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kulo-daily-eval-")));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const envRoot = path.join(dir, "env-root");
  fs.mkdirSync(envRoot, { recursive: true });

  let paidApiCalls = 0;
  const faux = fauxProvider({ provider: "openai", models: [{ id: "cloud-paid-model" }] });
  faux.setResponses(Array.from({ length: 16 }, () => () => { paidApiCalls += 1; return fauxAssistantMessage([fauxText("PAID_API_FORBIDDEN")]); }));
  const models = createModels();
  models.setProvider(faux.provider);

  const clientId = "antigravity:local";
  const externalClients: Record<string, ExternalClientConnection> = {
    [clientId]: {
      id: clientId, kind: "antigravity", envId: "local", label: "Antigravity @ Local", executable: process.execPath, verifiedAt: Date.now(),
      models: [{ id: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["low", "medium", "high"], effortCapability: "supported", isDefault: true }],
      updatedAt: Date.now(),
    },
  };
  const roles: Record<string, RolePreset> = {
    codex: {
      id: "codex", label: "Codex Worker", whenToUse: "Deep repository diagnostics, refactoring, and automated test runs.",
      prompt: "Execute cleanly.", enabled: true, readOnly: true, allowSubagents: false,
      provider: "native-client-only", modelId: "codex-native", external: { kind: "codex", envId: "local", verifiedAt: Date.now() },
    },
  };

  let capturedHandler: MainBrainToolHandler | undefined;
  const origSetMain = EnvManager.prototype.setMainBrainToolHandler;
  vi.spyOn(EnvManager.prototype, "setMainBrainToolHandler").mockImplementation(function (this: EnvManager, handler) {
    capturedHandler = handler;
    origSetMain.call(this, handler);
  });

  const config: KuloHubConfigOverrides = {
    authToken: HUB_TEST_ADMIN_TOKEN, stateDir: path.join(dir, "state"), identityDir: path.join(dir, "identity"),
    localEnvRoot: envRoot, enableLocalEnv: false, envTokens: {}, watchdogMinutes: 0,
    memory: { enabled: false } as KuloHubConfigOverrides["memory"],
    model: { baseUrl: "https://api.example.com/v1", apiMode: "openai-completions", defaultProvider: "openai", defaultModel: "cloud-paid-model", thinkingLevel: "off", apiKey: "" },
    roles,
  };
  const hub = await openTestHub({ config, models });
  cleanups.push(() => hub.close());

  await hub.harness.commit(async (tx) => { (await tx.doc(KuloSettingsDoc)).externalClients = structuredClone(externalClients); }, context);
  const view = hub.getSettingsView();
  await hub.updateSettingsBlock("model", view.blocks.model.revision, { ...view.blocks.model.value, mainBrain: { provider: "acp:antigravity", modelId: "gemini-4-neon", thinkingLevel: "medium" } }, context);

  const localEnv: EnvNodeDescriptor = {
    id: "local", name: "Mac Studio", kind: "local", executionKind: "pi-env", online: true, platform: "darwin", arch: "arm64",
    rootDir: envRoot, capabilities: ["worker-isolation", "external-agents"], connectedAt: 1, lastSeenAt: 1,
  };
  vi.spyOn(hub.envManager, "getEnvDescriptor").mockImplementation((id) => (id === "local" ? localEnv : undefined));
  vi.spyOn(hub.envManager, "listEnvs").mockImplementation(() => [structuredClone(localEnv)]);

  const registry = new ProjectDirectoryRegistry({ deviceId: "local", filePath: path.join(envRoot, ".kulo-env", "grants.json"), scratchRoot: path.join(envRoot, "scratch") });
  const seenPrompts: string[] = [];
  let sessionSeq = 0;

  const externalSvc = new ExternalAgentService({
    envId: "local", rootDir: envRoot, projectRegistry: registry,
    mainBrainToolHandler: async (inv) => { if (!capturedHandler) throw new Error("Missing handler"); return capturedHandler(inv); },
    pipeFactory: async (spec: ExternalAgentPipeOptions) => {
      let finishExit!: (code: number) => void;
      const exited = new Promise<number>((resolve) => { finishExit = resolve; });
      let sessionId = "";
      let activePromptId: number | undefined;
      let cancelCb: (() => void) | undefined;
      const emit = (payload: unknown) => spec.onStdout(Buffer.from(`${JSON.stringify(payload)}\n`));
      const configOptions = [
        { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }] },
        { id: "thought_level", name: "Thinking", category: "thought_level", type: "select", currentValue: "medium", options: [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }] },
      ];
      return {
        write(data: string) {
          for (const line of data.split("\n")) {
            if (!line.trim()) continue;
            const msg = JSON.parse(line) as Record<string, unknown>;
            const id = msg.id as number | undefined;
            if (msg.method === "initialize" && id !== undefined) {
              emit({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true }, promptCapabilities: { image: true }, sessionCapabilities: { resume: {} }, _meta: { antigravity: { systemPrompt: { append: true } } } } } });
            } else if ((msg.method === "session/new" || msg.method === "session/resume") && id !== undefined) {
              sessionId = ((msg.params ?? {}) as { sessionId?: string }).sessionId || `eval-sess-${++sessionSeq}`;
              emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "available_commands_update", availableCommands: [] } } });
              emit({ jsonrpc: "2.0", id, result: { sessionId, configOptions } });
            } else if (msg.method === "session/set_config_option" && id !== undefined) {
              emit({ jsonrpc: "2.0", id, result: { configOptions } });
            } else if (msg.method === "session/prompt" && id !== undefined) {
              const blocks = ((msg.params ?? {}) as { prompt?: Array<{ text?: string }> }).prompt ?? [];
              const promptText = blocks.map((b) => b.text ?? "").filter(Boolean).join("\n");
              seenPrompts.push(promptText);
              const isSteer = activePromptId !== undefined;
              if (activePromptId !== undefined) emit({ jsonrpc: "2.0", id: activePromptId, result: { stopReason: "end_turn" } });
              activePromptId = id;
              const finish = (stopReason = "end_turn") => {
                if (activePromptId === id) activePromptId = undefined;
                emit({ jsonrpc: "2.0", id, result: { stopReason } });
              };
              void options.onAcpTurn({
                promptText, isSteer,
                emitText: (text) => emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } }),
                finish,
                onCancel: (fn) => { cancelCb = fn; },
              });
            } else if (msg.method === "session/cancel") {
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

  vi.spyOn(hub.envManager, "requestExternalAgent").mockImplementation(
    async (_envId: string, request: ExternalAgentRequest, signal?: AbortSignal): Promise<ExternalAgentResponse> => {
      if (options.rejectSteer && request.operation === "steer") throw new Error("Run already completing");
      return externalSvc.request(request, signal);
    },
  );

  return { hub, seenPrompts, getPaidApiCalls: () => paidApiCalls, setOnline: (online: boolean) => { localEnv.online = online; } };
}

describe("Kulo daily-quality behavioral regression evals (W4.2)", () => {
  it("1. enforces the zero-paid-API Main Brain invariant across wake-gate, bilingual fallback, localOnly auto-title, and retry", async () => {
    const state = {
      topics: { root: { conversationId: 1 }, t2: { conversationId: 2 } },
      conversationToTopic: { "1": "root", "2": "t2" },
      conversationToTicket: { "10": "T-1" },
      conversationToSubagent: { "11": "sub-1" },
    };
    expect(shouldSubmitAsContextOnlyWrite(true, 1, state)).toBe(true);
    expect(shouldSubmitAsContextOnlyWrite(true, 2, state)).toBe(true);
    expect(shouldSubmitAsContextOnlyWrite(true, 10, state)).toBe(false);
    expect(shouldSubmitAsContextOnlyWrite(false, 1, state)).toBe(false);
    expect((buildContextOnlyWriteEntry("[WAKE]", CoordinatorEventEntry.kind, { eventKind: "assistant_proactive_wake" }).data as Record<string, unknown>).contextOnly).toBe(true);

    const localCall = vi.fn().mockResolvedValue("Antigravity is offline right now; I kept your paid API untouched.");
    const enFallback = await generateMainBrainFallback({
      error: new Error("no_online_antigravity"),
      userMessage: "Summarize my notes",
      language: "en",
      alternatives: { otherOnlineAntigravityDevices: [], otherExternalClients: ["Codex (Mac Studio)"], apiProviderLabel: "openai/gpt-5" },
      ambientModel: {
        status: async () => ({ mode: "local-managed", engine: "omlx", modelId: "qwen3-4b", running: true, revision: 1 }),
        completeDedicatedBackgroundJson: localCall,
      },
    });
    expect(enFallback).toMatchObject({ reason: "main_brain_offline", usedLocalModel: true });
    expect(localCall.mock.calls[0]?.[0]).toMatchObject({ localOnly: true });
    expect(localCall.mock.calls[0]?.[0]?.systemPrompt).toContain("plain English");

    const zhFixed = await generateMainBrainFallback({
      error: new Error("429 resource_exhausted"),
      userMessage: "帮我查资料",
      language: "zh",
      alternatives: { otherOnlineAntigravityDevices: [], otherExternalClients: [], apiProviderLabel: "openai/gpt-5" },
    });
    expect(zhFixed).toMatchObject({ reason: "main_brain_quota", usedLocalModel: false });
    expect(zhFixed.message).toContain("不会自动切去消耗你的付费 API");

    let localTitlePosts = 0;
    const loopback = http.createServer((req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "qwen3-local" }] }));
        return;
      }
      localTitlePosts += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: '{"title":"本机零扣费标题"}' } }] }));
    });
    await new Promise<void>((resolve) => loopback.listen(0, "127.0.0.1", resolve));
    const port = (loopback.address() as { port: number }).port;
    cleanups.push(() => new Promise<void>((resolve) => loopback.close(() => resolve())));

    const fx = await openEvalHub({
      onAcpTurn: (turn) => {
        turn.emitText("主脑直接完成回复，未消耗任何云端 API。");
        turn.finish("end_turn");
      },
    });
    await fx.hub.harness.commit(async (tx) => {
      (await tx.doc(AssistantDoc)).backgroundModel = { mode: "local-managed", engine: "omlx", modelId: "qwen3-local", port, revision: 1 };
    }, context);
    await fx.hub.ambientModel.start();

    const localTopic = await fx.hub.createTopic(undefined, context);
    await fx.hub.sendUserMessage("帮我整理本周架构评审清单", { topicId: localTopic.id, requestId: "eval-local-title" }, context);
    await waitFor(async () => ((await fx.hub.listTopics(context)).find((t) => t.id === localTopic.id)?.title === "本机零扣费标题" ? true : undefined));
    expect(localTitlePosts).toBe(1);

    // Paid kulo-provider and auto mode BOTH cancel localOnly title jobs cleanly with 0 paid cloud calls
    for (const [mode, reqId, msg] of [
      ["kulo-provider", "eval-cloud-title", "排查生产网关连接重置问题"],
      ["auto", "eval-auto-title", "检查服务器磁盘日志归档策略"],
    ] as const) {
      await fx.hub.harness.commit(async (tx) => {
        (await tx.doc(AssistantDoc)).backgroundModel =
          mode === "kulo-provider"
            ? { mode: "kulo-provider", providerId: "openai", modelId: "cloud-paid-model", revision: 2 }
            : { mode: "auto", revision: 3 };
      }, context);
      const topic = await fx.hub.createTopic(undefined, context);
      await fx.hub.sendUserMessage(msg, { topicId: topic.id, requestId: reqId }, context);
      await waitFor(async () => ((await fx.hub.harness.snapshot(KuloStateDoc, context))?.topicTitles?.[topic.id]?.status === "cancelled" ? true : undefined));
    }

    fx.setOnline(false);
    await fx.hub.sendUserMessage("离线触发重试验证", { requestId: "eval-retry-offline" }, context);
    await waitFor(async () => {
      const v = await fx.hub.getTopicView("root", context);
      return !v.live.busy && v.live.runFailure?.reason === "main_brain_offline" ? v : undefined;
    });
    fx.setOnline(true);
    expect(await fx.hub.retryTurn("root", "eval-retry-btn", context)).toEqual({ retried: true });
    await waitFor(async () => {
      const v = await fx.hub.getTopicView("root", context);
      return !v.live.busy && v.messages.some((m) => m.role === "assistant" && m.text.includes("未消耗任何云端 API")) ? v : undefined;
    });
    expect(fx.getPaidApiCalls()).toBe(0);
  });

  it("2. guarantees zero raw internal, secret, or private-health leaks across LiveStreamState, tool-step-summary, kulo-error, and live-status", () => {
    const baseLive: LiveStreamState = { busy: false, activeTools: [], queuedCount: 0 };
    const toolCases = [
      { raw: "Run mcp_kulo-brain_kulo_memory", norm: "kulo_memory", labelKey: "memory_access", zh: "正在访问记忆…", en: "Accessing memory…" },
      { raw: "mcp_kulo-brain_kulo_dispatch", norm: "kulo_dispatch", labelKey: "kulo_dispatch", zh: "正在派发任务…", en: "Dispatching task…" },
      { raw: "Run mcp_kulo-brain_kulo_tasks", norm: "kulo_tasks", labelKey: "kulo_status", zh: "正在查看任务状态…", en: "Checking task status…" },
      { raw: "search_web", norm: "web_search", labelKey: "web_search", zh: "正在搜索…", en: "Searching…" },
    ] as const;

    for (const tc of toolCases) {
      const live = mergeMainBrainLiveOverlay(baseLive, {
        busy: true, streamingText: "", streamingThinking: "", activeTools: [{ id: "t-1", name: tc.raw, status: "running" }],
      });
      expect(live.activeTools[0]?.name).toBe(tc.norm);
      expect(live.activeTools[0]?.actionMeta?.labelKey).toBe(tc.labelKey);
      expect(JSON.stringify(live)).not.toMatch(/mcp_kulo-brain_|search_web/);
      for (const showProcess of [false, true]) {
        expect(resolveLiveWaitStatus(live, { showProcess, language: "zh" }).label).toBe(tc.zh);
        expect(resolveLiveWaitStatus(live, { showProcess, language: "en" }).label).toBe(tc.en);
      }
    }
    expect(resolveToolActionLabel({ name: "kulo_memory", actionMeta: { labelKey: "memory_access", status: "ok" }, running: false, language: "zh" })).toBe("访问记忆");
    expect(resolveToolActionLabel({ name: "kulo_memory", actionMeta: { labelKey: "memory_access", status: "ok" }, running: false, language: "en" })).toBe("Accessed memory");

    const secretDetail =
      "Antigravity failed with Bearer tok_supersecret1234567890 and sk-antigravity1234567890abcdef. " +
      "Available alternatives: Other online Antigravity devices: Mac Studio; Connected external clients: Codex (Mac Studio). " +
      "Please retry or switch models in Settings -> Models.";
    expect(secretDetail.length).toBeGreaterThan(180);

    for (const [reason, retryable] of [
      ["main_brain_quota", true], ["main_brain_offline", true], ["main_brain_auth", true], ["main_brain_isolation", false], ["main_brain", true],
    ] as const) {
      const proto = describeKuloError({ reason, detail: secretDetail });
      expect(proto).toMatchObject({ retryable, suggestModelSettings: true });
      expect(proto.rawDetail).toBeUndefined();
      expect(proto.hint.length).toBeGreaterThan(180);
      expect(proto.hint).not.toMatch(/tok_supersecret1234567890|sk-antigravity1234567890abcdef/);
      setLanguage("en");
      const webEn = describeLocalizedKuloError({ reason, detail: secretDetail });
      expect(webEn).toMatchObject({ retryable, suggestModelSettings: true });
      expect(webEn.rawDetail).toBeUndefined();
      expect(webEn.hint).toContain("Settings -> Models");
      expect(webEn.hint).not.toMatch(/tok_supersecret1234567890|sk-antigravity1234567890abcdef/);
      setLanguage("zh");
    }

    const memErr = finalizeToolActionMeta(buildLiveToolActionMeta("Run mcp_kulo-brain_kulo_memory"), {
      name: "Run mcp_kulo-brain_kulo_memory", isError: true, content: [{ type: "text", text: "Heart rate 122 bpm private record" }],
    });
    expect(memErr.errorBrief).toBeUndefined();

    const delta = buildMainBrainDeltaContext({
      orderedEntries: [{ id: 5, kind: CoordinatorEventEntry.kind, data: { eventKind: "assistant_proactive_wake", privateContext: true, createdAt: 1 }, model: [{ role: "user", content: "[HEALTH_ALERT]" }] } as never],
      excludeEntryIds: new Set(), queuedInputEntryIds: new Set(), resetSession: false, envs: [], redact: (s) => s,
    });
    expect(delta.hasPrivateHealth).toBe(true);
  });

  it("3. guarantees seamless turn lifecycle (no pre-commit busy:false, deferred-steer continuity, error busy cleanup, clean abort)", async () => {
    let turnNum = 0;
    let steer1Started!: () => void;
    const waitSteer1 = new Promise<void>((r) => { steer1Started = r; });
    let releaseSteer1!: () => void;
    const gateSteer1 = new Promise<void>((r) => { releaseSteer1 = r; });
    let abortStarted!: () => void;
    const waitAbortStart = new Promise<void>((r) => { abortStarted = r; });

    const fx = await openEvalHub({
      rejectSteer: true,
      onAcpTurn: async (turn) => {
        turnNum += 1;
        if (turnNum === 1) { turn.emitText("正常无缝回复内容。"); await new Promise((r) => setTimeout(r, 30)); turn.finish("end_turn"); return; }
        if (turnNum === 2) { steer1Started(); await gateSteer1; turn.emitText("第一段结论。"); turn.finish("end_turn"); return; }
        if (turnNum === 3) { turn.emitText("第二段追问补充。"); turn.finish("end_turn"); return; }
        if (turnNum === 4) { turn.finish("end_turn"); return; }
        if (turnNum === 5) { turn.emitText("准备写入但发生提交异常"); turn.finish("end_turn"); return; }
        if (turnNum === 6) { abortStarted(); turn.emitText("准备长回复..."); turn.onCancel(() => turn.finish("cancelled")); return; }
        turn.emitText("中止后的新对话正常完成。");
        turn.finish("end_turn");
      },
    });

    const frames: Array<{ busy: boolean; assistants: number }> = [];
    cleanups.push(fx.hub.subscribe({ onTopicView: (_id, messages, live) => { frames.push({ busy: live.busy, assistants: messages.filter((m) => m.role === "assistant").length }); } }));

    await fx.hub.sendUserMessage("测试无缝提交", { requestId: "eval-life-1" }, context);
    await waitFor(async () => { const v = await fx.hub.getTopicView("root", context); return !v.live.busy && v.messages.some((m) => m.role === "assistant" && m.text.includes("正常无缝回复内容")) ? v : undefined; });
    expect(frames.slice(frames.findIndex((f) => f.busy)).some((f) => !f.busy && f.assistants === 0)).toBe(false);
    await waitFor(async () => ((await fx.hub.harness.snapshot(KuloStateDoc, context))?.topics?.root?.lastMessagePreview?.includes("正常无缝回复内容") ? true : undefined));

    frames.length = 0;
    await fx.hub.sendUserMessage("先说第一段", { requestId: "eval-life-s1" }, context);
    await waitSteer1;
    await fx.hub.sendUserMessage("插一句第二段", { requestId: "eval-life-s2" }, context);
    await new Promise((r) => setTimeout(r, 30));
    releaseSteer1();
    await waitFor(async () => { const v = await fx.hub.getTopicView("root", context); return !v.live.busy && v.messages.some((m) => m.role === "assistant" && m.text.includes("第二段追问补充")) ? v : undefined; });
    let droppedFalse = false;
    let bouncedTrue = false;
    for (const f of frames.slice(frames.findIndex((x) => x.busy))) {
      if (!f.busy) droppedFalse = true;
      else if (droppedFalse) bouncedTrue = true;
    }
    expect(bouncedTrue).toBe(false);

    await fx.hub.sendUserMessage("空回复边界测试", { requestId: "eval-life-empty" }, context);
    const emptyView = await waitFor(async () => { const v = await fx.hub.getTopicView("root", context); return !v.live.busy && v.live.runFailure ? v : undefined; });
    expect(emptyView.live.runFailure?.reason).toBe("main_brain");

    let commitRejectCount = 0;
    const origConv = fx.hub.harness.conversation.bind(fx.hub.harness);
    const convSpy = vi.spyOn(fx.hub.harness, "conversation").mockImplementation(async (id, ctx) => {
      const conv = await origConv(id, ctx);
      if (!conv) return conv;
      const origSubmit = conv.submit.bind(conv);
      return new Proxy(conv, {
        get(target, prop) {
          if (prop === "submit") {
            return (first: unknown, second?: unknown) => {
              const draft = (second && typeof second === "object" && "type" in second ? second : first) as { type?: string; entry?: { kind?: string } };
              if (draft?.type === "write" && draft.entry?.kind === AssistantEntry.kind) {
                commitRejectCount += 1;
                return Promise.reject(new Error("eval commit rejected"));
              }
              return origSubmit(first as never, second as never);
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    });
    await fx.hub.sendUserMessage("提交失败清理 busy 测试", { requestId: "eval-life-commit-fail" }, context);
    const commitFailView = await waitFor(async () => { const v = await fx.hub.getTopicView("root", context); return !v.live.busy && commitRejectCount > 0 && v.live.runFailure ? v : undefined; });
    convSpy.mockRestore();
    expect(commitRejectCount).toBe(1);
    expect(commitFailView.live.busy).toBe(false);
    expect(commitFailView.live.runFailure?.reason).toBe("main_brain");

    await fx.hub.sendUserMessage("长任务将被中止", { requestId: "eval-life-abort" }, context);
    await waitAbortStart;
    await fx.hub.abortForegroundTurn("root", context);
    const afterAbort = await waitFor(async () => { const v = await fx.hub.getTopicView("root", context); return !v.live.busy && v.messages.some((m) => m.role === "system_note" && m.text.includes("已停止回复")) ? v : undefined; });
    expect((await fx.hub.harness.snapshot(MainBrainStateDoc, context))?.sessions?.[String(afterAbort.conversationId)]?.syncedThroughEntryId).toBeGreaterThan(0);

    await fx.hub.sendUserMessage("继续聊下一句", { requestId: "eval-life-after-abort" }, context);
    await waitFor(async () => { const v = await fx.hub.getTopicView("root", context); return !v.live.busy && v.messages.some((m) => m.role === "assistant" && m.text.includes("中止后的新对话正常完成")) ? v : undefined; });
    expect(fx.seenPrompts.at(-1)).toContain("[KULO_TURN_ABORTED]");
    expect(fx.getPaidApiCalls()).toBe(0);
  });

  it("4. verifies 3+1 multi-device dispatch rules, explicit @agent routing fidelity, and EN/ZH prompt propagation", async () => {
    const envs: EnvNodeDescriptor[] = [
      { id: "env-studio", name: "Mac Studio", kind: "local", executionKind: "pi-env", online: true, platform: "darwin", arch: "arm64", rootDir: "/srv", capabilities: ["external-agents"], connectedAt: 1, lastSeenAt: 1 },
      { id: "env-mbp", name: "MacBook Pro", kind: "remote", executionKind: "pi-env", online: true, platform: "darwin", arch: "arm64", rootDir: "/Users/dev", capabilities: ["external-agents"], connectedAt: 1, lastSeenAt: 1 },
    ];
    const projects: ProjectView[] = [
      { id: "proj-kulo", name: "Kulo", deviceId: "env-mbp", workspaceDir: "/Users/dev/Documents/Moco", directoryId: "d1", revision: 1, grantRevision: 1, notes: "", createdAt: 1, updatedAt: 1, availability: "ready", deviceName: "MacBook Pro" },
    ];
    const roles: Record<string, RolePreset> = {
      codex: {
        id: "codex", label: "Codex Worker",
        whenToUse: "Use for repository-wide code reviews, targeted edits, refactoring, and automated test suite execution.",
        prompt: "Be concise.", enabled: true, readOnly: false, external: { kind: "codex", envId: "env-mbp", verifiedAt: 1 },
      },
    };

    const enPrompt = buildMainBrainSystemPromptAppend({
      agentName: "Kulo", language: "en", localEnvId: "env-studio", envs,
      projects: [{ ...projects[0]!, workspaceDir: "/Users/dev/Documents/Moco-sk-secretpath1234567890" }],
      roles: {
        codex: { ...roles.codex!, whenToUse: "Use for reviews without leaking Bearer tok_rolesecret1234567890 across packages and automated test runs." },
        scout: defaultRolePresets("zh-CN").scout!,
      },
      identityDocuments: [{ file: "SOUL.md", text: "Stay calm. Secret sk-docsecret1234567890 must be masked." }],
      redact: (text) => text.replace(/custom-token/g, "[REDACTED]"),
    });
    expect(enPrompt).toContain("# Multi-Device Dispatch Ownership (3+1)");
    expect(enPrompt).toContain("local/always-on");
    expect(enPrompt).toContain("Default to English");
    expect(enPrompt).toContain("workspace=/Users/dev/Documents/Moco-");
    expect(enPrompt).toContain("Scout (id=scout,");
    expect(enPrompt).not.toMatch(/sk-secretpath1234567890|tok_rolesecret1234567890|sk-docsecret1234567890|侦察/);
    expect(Array.from(enPrompt.split("\n").find((l) => l.includes("Codex Worker"))!.split(" — when: ")[1]!).length).toBeLessThanOrEqual(80);

    const zhPrompt = buildMainBrainSystemPromptAppend({ agentName: "Kulo", language: "zh", localEnvId: "env-studio", envs, projects, roles });
    expect(zhPrompt).toContain("# 多设备派单归属原则（3+1）");
    expect(zhPrompt).toContain("本机/常驻");
    expect(zhPrompt).toContain("默认使用中文回复");
    expect(zhPrompt).toContain("workspace=/Users/dev/Documents/Moco");

    const intent = extractAgentDispatchIntent("@codex 帮我检查一下构建日志", roles, envs);
    expect(intent?.targets).toHaveLength(1);
    expect(intent?.targets[0]).toMatchObject({ agentId: "codex", kind: "codex" });

    const fx = await openEvalHub({
      onAcpTurn: (turn) => {
        turn.emitText("收到，已按指定智能体约束处理。");
        turn.finish("end_turn");
      },
    });
    await fx.hub.sendUserMessage("@codex 帮我检查构建状态", { requestId: "eval-at-agent" }, context);
    await waitFor(async () => { const v = await fx.hub.getTopicView("root", context); return !v.live.busy && v.messages.some((m) => m.role === "assistant" && m.text.includes("指定智能体约束")) ? v : undefined; });
    expect(fx.seenPrompts[0]).toContain("[KULO_AGENT_ASSIGNMENT]");
    expect(fx.seenPrompts[0]).toContain('"agentId":"codex"');
    expect(fx.getPaidApiCalls()).toBe(0);
  });
});
