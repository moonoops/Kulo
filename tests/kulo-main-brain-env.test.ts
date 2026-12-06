import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  AssistantEntry, createRegistry, defineExtension, defineTool, Harness, MemoryStorage,
  type Conversation, type EntryId, type EntryRecord,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj } from "@earendil-works/pi-schema";
import type { MainBrainMcpInvocation } from "../packages/env/src/loopback-mcp-server.js";
import {
  directExternalClientRoleId, type EnvNodeDescriptor, type ExternalAgentRequest,
  type ExternalAgentResponse, type ExternalClientConnection, type RolePreset, type TicketCardView,
} from "@kulo/protocol";
import { connectAcp, type ExternalDriverContext } from "../packages/env/src/external-agent-drivers.js";
import {
  ExternalAgentService, isExternalAgentRequest, isExternalAgentResponse,
} from "../packages/env/src/external-agents.js";
import { isValidExternalToolRequestMessage } from "../packages/env/src/external-agent-validation.js";
import {
  assertIsolatedMainBrainCommands, ensureMainBrainIsolationDirs, isAllowedMainBrainPermission,
  launchMainBrainAcpTurn, MAIN_BRAIN_ISOLATION_ERROR_CODE as ISO_ERR, selectMainBrainPermissionChoice,
} from "../packages/env/src/main-brain-acp-host.js";
import { startMainBrainMcp, validateMainBrainToolArguments } from "../packages/env/src/loopback-mcp-server.js";
import { ProjectDirectoryRegistry } from "../packages/env/src/project-directories.js";
import { AssistantProactiveWakeService } from "../packages/hub/src/assistant-proactive.js";
import { AssistantDoc, ensureAssistantState } from "../packages/hub/src/assistant-state.js";
import { resolveHubConfig } from "../packages/hub/src/config.js";
import { extractDisplayMessages } from "../packages/hub/src/hub.js";
import { KuloSettingsDoc, SettingsUpdateError } from "../packages/hub/src/settings.js";
import { CoordinatorEventEntry, KuloStateDoc, WorkerRelayEntry, type KuloDurableState } from "../packages/hub/src/state.js";
import { createRunHealthController } from "../packages/hub/src/run-health-extension.js";
import { ORCHESTRATOR_MAX_TURNS, SETTINGS_ASSISTANT_MAX_TURNS, SUBAGENT_MAX_TURNS, WORKER_MAX_TURNS, WRAP_UP_MARGIN_TURNS, resolveRoleTurnBudget } from "../packages/hub/src/run-health-policy.js";
import { submitAutomaticChatInput } from "../packages/hub/src/chat-control.js";
import { HubDeliveryCoordinator } from "../packages/hub/src/hub-delivery-coordinator.js";
import { HubHostActions } from "../packages/hub/src/hub-host-actions.js";
import {
  InlineDispatchWaiters, LiveSettingsStore, TurnContextReader, type HubRuntimeGates,
} from "../packages/hub/src/hub-kernel-ports.js";
import { MainBrainAcpRunner } from "../packages/hub/src/main-brain-acp-runner.js";
import { buildContextOnlyWriteEntry, shouldSubmitAsContextOnlyWrite } from "../packages/hub/src/main-brain-wake-gate.js";
import { MainCheckinScheduler } from "../packages/hub/src/main-checkin-scheduler.js";
import { createWorkerTicketTask } from "../packages/hub/src/scheduler.js";
import { ensureDefaultRootTopic, WorkerRecoveryEntry } from "../packages/hub/src/state.js";
import {
  applySettingsBlockUpdate, hydrateSettingsFromConfig, parseMainBrainConfig,
  rollbackSettingsToSnapshot, toPublicSettingsView, validateMainBrainConfig,
} from "../packages/hub/src/settings.js";
import {
  createMainBrainMcpDispatcher, MAIN_BRAIN_MCP_RESULT_MAX_BYTES, MainBrainMcpDispatchError,
  type MainBrainAuthorizedTurn, type MainBrainMcpDispatchDeps,
} from "../packages/hub/src/main-brain-wiring.js";
import {
  TicketControlService, type StopTicketOrigin, type TicketControlPorts,
} from "../packages/hub/src/ticket-control-service.js";
import { resolveDispatchAgentAndEnv, resolveDispatchDomain } from "../packages/hub/src/ticket-dispatch.js";
import {
  hasModelDispatchOrigin, isModelDispatch, isTrustedManualDispatch, MAX_ORIGIN_TURN_INPUT_ENTRY_IDS,
  normalizeModelOriginTurn, resolveOriginTurnControlInputs, selectOriginTurnControlInputs,
  TicketDispatchService, type DispatchTicketInput,
} from "../packages/hub/src/ticket-dispatch-service.js";
import { TicketReconciler } from "../packages/hub/src/ticket-reconciler.js";
import { KuloUiCards, KuloUserEntry } from "../packages/hub/src/ui-cards.js";
import {
  buildAntigravityMainBrainGroup, buildMainModelChangePatch, buildMainProviderChangePatch,
  buildMainThinkingChangePatch, MAIN_BRAIN_ANTIGRAVITY_LABEL, MAIN_BRAIN_ANTIGRAVITY_PROVIDER_ID,
  pickDefaultMainBrainModel, resolveActiveMainModelSelection, withMainBrainProviderGroup,
} from "../packages/web/src/features/settings/main-brain-provider-options.js";
import {
  buildProviderModelGroups, selectedDefaultProvider,
} from "../packages/web/src/features/settings/settings-helpers.js";
import { callMcpJsonRpc, createFakeAcpPipe, type FakeAcpHarness } from "./helpers/acp-harness.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { createHubFixture, createScriptedModels, textTurn, toolTurn } from "./helpers/hub-harness.js";
import { createDeferred as deferred, registerCleanup, useTempDir, waitFor } from "./helpers/temp-env.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const noop = () => {};
const asyncNoop = async () => {};
const AG_PROV = "acp:antigravity" as const;
const NEON = "gemini-4-neon";
const CARBON = "gemini-4-carbon";
const OPUS = "claude-opus-5-5";
const FAST = "fast-no-think";
const EFF3 = ["low", "medium", "high"];
const EFF4 = ["low", "medium", "high", "xhigh"];
const AG_ERR = "请先在「智能体 → 第三方 Agent」连接 Antigravity 客户端。";
const mb = (modelId = NEON, thinkingLevel = "medium", provider: string = AG_PROV) =>
  ({ provider, modelId, thinkingLevel });
const rejCode = (p: Promise<unknown>, code: string, status?: number) =>
  expect(p).rejects.toMatchObject(status ? { code, status } : { code });

const runReq = (
  taskId: string, requestId: string, conversationId: number, turnToken: string, prompt: string, cwd: string,
  ex: { runEpoch?: number; sessionId?: string; systemPromptAppend?: string } = {},
) => ({
  operation: "run" as const,
  binding: { kind: "antigravity" as const, envId: "local", executable: process.execPath },
  taskId, runEpoch: ex.runEpoch ?? 1, requestId,
  ...(ex.sessionId ? { sessionId: ex.sessionId } : {}),
  prompt, cwd, readOnly: true, allowSubagents: false, timeoutMs: 10_000,
  mainBrain: {
    mode: "main_brain" as const, conversationId, turnToken, agentName: "kulo-main",
    ...(ex.systemPromptAppend ? { systemPromptAppend: ex.systemPromptAppend } : {}),
  },
});

const makeRegistry = (rootDir: string) => new ProjectDirectoryRegistry({
  deviceId: "local", filePath: path.join(rootDir, ".kulo-env", "grants.json"), scratchRoot: path.join(rootDir, "scratch"),
});

const launchMain = (o: {
  stateDir: string;
  homeDir?: string;
  availableCommandsTimeoutMs?: number;
  request: ReturnType<typeof runReq>;
  acp: FakeAcpHarness;
  complete?: ReturnType<typeof vi.fn>;
}) => launchMainBrainAcpTurn({
  stateDir: o.stateDir, homeDir: o.homeDir, availableCommandsTimeoutMs: o.availableCommandsTimeoutMs,
  executable: process.execPath, request: o.request, pipe: o.acp.pipeFactory,
  toolHandler: async () => ({ ok: true }), event: noop, session: noop, submitted: noop,
  complete: o.complete ?? vi.fn(),
});

const waitRunCompleted = (svc: ExternalAgentService, runId: string) => waitFor(async () => {
  const resp = await svc.request({ operation: "inspect", runId });
  return resp.type === "run" && resp.run.state === "completed" ? resp : undefined;
}, 4_000);

describe("ACP Main Brain Env host, isolation gate, permissions, and MCP bridge", () => {
  it("enforces noLocalClient, systemPrompt.append on new & resume, and exact-name permission allowlist", async () => {
    const cwd = useTempDir("kulo-main-acp-drv-");
    for (const resumeSessionId of [undefined, "sess-existing-1"]) {
      const events: Array<{ type: string; text: string }> = [];
      const complete = vi.fn();
      const onCommands = vi.fn();
      const acp = createFakeAcpPipe({
        sessionIdPrefix: "sess-new", availableCommands: [{ name: "plan" }, { name: "grill-me" }, { name: "learn" }],
        onTurn: (turn) => {
          acp.emit({ jsonrpc: "2.0", id: "fs-1", method: "fs/read_text_file", params: { sessionId: turn.sessionId, path: "/etc/passwd" } });
          acp.emit({ jsonrpc: "2.0", id: "term-1", method: "terminal/create", params: { sessionId: turn.sessionId, command: "id" } });
          turn.emitThought("pondering...");
          turn.emitText("OK");
          setTimeout(() => turn.finish("end_turn"), 25);
        },
      });
      const ctx: ExternalDriverContext = {
        binding: { kind: "antigravity", envId: "local" }, executable: process.execPath, cwd, readOnly: true, noLocalClient: true,
        extraArgs: ["--agent", "kulo-main", "--include-default-customizations=false", "--gemini-dir", path.join(cwd, "iso")],
        systemPromptMetaAppend: "DYNAMIC_CONTEXT_BLOCK", sessionId: resumeSessionId, prompt: "hello", timeoutMs: 10_000, servers: [],
        pipe: acp.pipeFactory, event: (type, text) => events.push({ type, text }), session: noop, submitted: noop, complete,
        permission: async () => "", onAvailableCommands: onCommands,
      };
      const { driver } = await connectAcp(ctx);
      registerCleanup(() => driver.close());
      await waitFor(() => (complete.mock.calls.length > 0 ? true : undefined), 4_000);
      expect(acp.latestPipe!.options.args).toEqual(expect.arrayContaining(["--agent", "kulo-main", "--include-default-customizations=false", "--gemini-dir"]));
      expect(acp.sent.find((m) => m.method === "initialize")?.params?.clientCapabilities).toEqual({ fs: { readTextFile: false, writeTextFile: false }, terminal: false });
      expect(acp.sent.find((m) => m.method === (resumeSessionId ? "session/resume" : "session/new"))?.params?._meta)
        .toEqual({ antigravity: { systemPrompt: { append: "DYNAMIC_CONTEXT_BLOCK" } } });
      expect([acp.sent.find((m) => m.id === "fs-1")?.error?.code, acp.sent.find((m) => m.id === "term-1")?.error?.code]).toEqual([-32601, -32601]);
      expect(onCommands).toHaveBeenCalledWith(["plan", "grill-me", "learn"]);
      expect(events).toEqual(expect.arrayContaining([{ type: "thought", text: "pondering..." }, { type: "message", text: "OK" }]));
      expect(complete).toHaveBeenCalledWith("completed");
    }

    const memT = "mcp_kulo-brain_kulo_memory";
    const oneP = "mcp_1password_environments_list_secrets";
    for (const [t, n] of [[`Run ${memT}`, memT], ['"Node.js LTS" on Web', "search_web"], ["Run mcp_kulo-brain_kulo_dispatch"], ["mcp_kulo-brain_kulo_tasks"], ["search_web"]] as Array<[string, string?]>) {
      expect(isAllowedMainBrainPermission(t, n)).toBe(true);
    }
    for (const [t, n] of [[`Run ${memT}`, "run_command"], ["search_web", oneP], ["run_command"], ["read_file"], [oneP], [`${memT}_extra`], [`Run ${memT}; rm -rf /`]] as Array<[string, string?]>) {
      expect(isAllowedMainBrainPermission(t, n)).toBe(false);
    }
    const choices = [{ id: "allow_once", label: "Allow" }, { id: "reject_once", label: "Reject" }];
    for (const [t, n, exp] of [[`Run ${memT}`, memT, "allow_once"], ['"Node.js LTS" on Web', "search_web", "allow_once"], [`Run ${memT}`, "run_command", "reject_once"], ["read_file", "read_file", "reject_once"], [oneP, undefined, "reject_once"]] as const) {
      expect(selectMainBrainPermissionChoice(t, choices, n)).toBe(exp);
    }

    const stateDir = useTempDir("kulo-main-perm-");
    const complete = vi.fn();
    const acp = createFakeAcpPipe({
      sessionIdPrefix: "s-perm", availableCommands: [{ name: "schedule" }, { name: "plan" }, { name: "grill-me" }, { name: "learn" }],
      onTurn: (turn) => {
        const opts = [{ optionId: "allow_once", kind: "allow_once", name: "Allow" }, { optionId: "reject_once", kind: "reject_once", name: "Reject" }];
        for (const [id, title, name] of [
          ["p1", `Run ${memT}`, memT], ["p2", '"Node.js LTS" on Web', "search_web"], ["p3", `Run ${memT}`, "run_command"],
          ["p4", "Run mcp_kulo-brain_kulo_dispatch"], ["p5", "read_file", "read_file"], ["p6", oneP],
        ] as Array<[string, string, string?]>) {
          acp.emit({
            jsonrpc: "2.0", id, method: "session/request_permission",
            params: { sessionId: turn.sessionId, toolCall: { toolCallId: id, ...(name ? { name } : {}), title }, options: opts },
          });
        }
        setTimeout(() => turn.finish("end_turn"), 30);
      },
    });
    const launched = await launchMain({ stateDir, acp, complete, request: runReq("main-conv-1", "req-perm-1", 1, "turn-perm-1", "perm", stateDir) });
    registerCleanup(async () => {
      launched.driver.close();
      await launched.mcp.close();
    });
    await waitFor(() => (complete.mock.calls.length > 0 ? true : undefined), 4_000);
    const outOf = (id: string) => (acp.sent.find((m) => m.id === id)?.result as { outcome?: { optionId?: string } } | undefined)?.outcome?.optionId;
    expect(["p1", "p2", "p3", "p4", "p5", "p6"].map(outOf)).toEqual(["allow_once", "allow_once", "reject_once", "allow_once", "reject_once", "reject_once"]);
  });

  it("fails closed on isolation violations while allowing session/resume and unknown plain built-ins", async () => {
    const fakeHome = useTempDir("kulo-fake-home-");
    const userGemini = path.join(fakeHome, ".gemini");
    fs.mkdirSync(path.join(userGemini, "config", "skills", "1password-environments"), { recursive: true });
    expect(() => ensureMainBrainIsolationDirs(userGemini, "kulo-main", fakeHome)).toThrow(ISO_ERR);

    const dirtyState = useTempDir("kulo-dirty-gemini-");
    const dirtyCfg = path.join(dirtyState, "main-brain-gemini", "config");
    fs.mkdirSync(dirtyCfg, { recursive: true });
    fs.writeFileSync(path.join(dirtyCfg, "mcp_config.json"), JSON.stringify({ mcpServers: { "1password_environments": { command: "op" } } }));
    expect(() => ensureMainBrainIsolationDirs(dirtyState, "kulo-main", fakeHome)).toThrow(ISO_ERR);

    expect(() => assertIsolatedMainBrainCommands(["schedule", "plan", "grill-me", "learn"])).not.toThrow();
    const warned: string[] = [];
    expect(() => assertIsolatedMainBrainCommands(["plan", "future-builtin"], { onUnknownBuiltin: (u) => warned.push(...u) })).not.toThrow();
    expect(warned).toEqual(["future-builtin"]);
    expect(() => assertIsolatedMainBrainCommands(["plan", "lark:im"])).toThrow(ISO_ERR);
    expect(() => assertIsolatedMainBrainCommands(["plan", "1password-environments"], { foreignNames: new Set(["1password-environments"]) })).toThrow(ISO_ERR);
    expect(() => assertIsolatedMainBrainCommands(Array.from({ length: 25 }, (_, i) => `cmd-${i}`))).toThrow(ISO_ERR);

    const cleanState = useTempDir("kulo-iso-live-");
    const complete = vi.fn();
    const foreignAcp = createFakeAcpPipe({ availableCommands: [{ name: "plan" }, { name: "1password-environments" }] });
    await expect(launchMain({ stateDir: cleanState, homeDir: fakeHome, acp: foreignAcp, complete, request: runReq("main-conv-2", "req-iso-1", 2, "turn-iso-1", "blocked", cleanState) })).rejects.toThrow(ISO_ERR);
    expect(foreignAcp.sent.some((m) => m.method === "session/prompt")).toBe(false);
    expect(complete).toHaveBeenCalledWith("failed", expect.stringContaining(ISO_ERR));

    const missingState = useTempDir("kulo-iso-missing-");
    const noCmdsAcp = createFakeAcpPipe({ availableCommands: false });
    await expect(launchMain({ stateDir: missingState, homeDir: fakeHome, availableCommandsTimeoutMs: 120, acp: noCmdsAcp, request: runReq("main-conv-3", "req-iso-missing", 3, "turn-iso-missing", "missing", missingState) })).rejects.toThrow(ISO_ERR);
    expect(noCmdsAcp.sent.some((m) => m.method === "session/prompt")).toBe(false);

    const resumeComplete = vi.fn();
    const resumed = await launchMain({
      stateDir: missingState, homeDir: fakeHome, availableCommandsTimeoutMs: 120,
      acp: createFakeAcpPipe({ availableCommands: false }), complete: resumeComplete,
      request: runReq("main-conv-3", "req-iso-resume", 3, "turn-iso-resume", "resume", missingState, { runEpoch: 2, sessionId: "s-existing-1" }),
    });
    registerCleanup(async () => {
      resumed.driver.close();
      await resumed.mcp.close();
    });
    await waitFor(() => (resumeComplete.mock.calls.length > 0 ? true : undefined), 4_000);
    expect(resumeComplete).toHaveBeenCalledWith("completed");
  });

  it("validates MCP args/auth, env guards, ExternalAgentService main-brain turns, and concurrent ACP steering", async () => {
    for (const [tool, args, ok] of [
      ["kulo_memory", { action: "recall", query: "火锅" }, true], ["kulo_memory", { action: "retain", content: "周三吃火锅" }, true],
      ["kulo_memory", { action: "retain" }, false],
      ["kulo_dispatch", { goal: "fix bug", target_device: "macbook", read_only: true, attachments: ["att-1"] }, true],
      ["kulo_dispatch", { goal: "fix bug", unknownKey: 1 }, false],
      ["kulo_tasks", { action: "status" }, true], ["kulo_tasks", { action: "stop", task_id: "t-1" }, true],
      ["kulo_tasks", { action: "stop" }, false], ["kulo_tasks", { action: "apply_staged", task_id: "t-1" }, false],
    ] as const) {
      expect(validateMainBrainToolArguments(tool, args)).toBe(ok);
    }

    const mcpCalls: MainBrainMcpInvocation[] = [];
    const mcp = await startMainBrainMcp({
      runId: "run-mcp-1", taskId: "main-conv-42", runEpoch: 3, cwd: "/tmp/main-brain-workspace", conversationId: 42, turnToken: "turn-tok-42",
      handler: async (inv) => {
        mcpCalls.push(inv);
        return { ok: true, echoed: inv.name };
      },
    });
    registerCleanup(() => mcp.close());
    const auth = mcp.server.headers[0]!.value;
    const unauth = await fetch(mcp.server.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    expect(unauth.status).toBe(401);
    const rpc = (id: number, method: string, params?: Record<string, unknown>) =>
      callMcpJsonRpc(mcp.server.url, auth, { jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
    expect((((await rpc(2, "tools/list")).body.result as { tools: Array<{ name: string }> })?.tools ?? []).map((t) => t.name))
      .toEqual(["kulo_memory", "kulo_dispatch", "kulo_tasks"]);
    expect(((await rpc(3, "tools/call", { name: "kulo_tasks", arguments: { action: "stop" } })).body.error as { code?: number })?.code).toBe(-32602);
    expect((await rpc(4, "tools/call", { name: "kulo_dispatch", arguments: { goal: "check repo", target_device: "macbook" } })).status).toBe(200);
    expect(mcpCalls).toEqual([{
      scopeKind: "main", runId: "run-mcp-1", taskId: "main-conv-42", runEpoch: 3, cwd: "/tmp/main-brain-workspace",
      allowSubagents: false, conversationId: 42, turnToken: "turn-tok-42", name: "kulo_dispatch", args: { goal: "check repo", target_device: "macbook" },
    }]);

    const req = runReq("main-brain-conv-7", "req-e2e-7", 7, "turn-e2e-7", "帮我记住暗号", "/", { systemPromptAppend: "ONLINE_DEVICES: macmini" });
    expect(isExternalAgentRequest(req)).toBe(true);
    const baseTool = { requestId: "a".repeat(32), scopeKind: "main" as const, runId: "req-e2e-7", taskId: "main-brain-conv-7", runEpoch: 1, cwd: "/tmp", allowSubagents: false, conversationId: 7, turnToken: "turn-e2e-7" };
    expect([
      isValidExternalToolRequestMessage({ ...baseTool, name: "kulo_memory", args: { action: "recall", query: "x" } }),
      isValidExternalToolRequestMessage({ ...baseTool, name: "kulo_task_report", args: {} }),
      isValidExternalToolRequestMessage({ requestId: "a".repeat(32), runId: "req-e2e-7", taskId: "t-1", runEpoch: 1, cwd: "/tmp", allowSubagents: false, name: "kulo_dispatch", args: {} }),
    ]).toEqual([true, false, false]);

    const rootDir = useTempDir("kulo-env-svc-");
    const receivedMainCalls: Array<MainBrainMcpInvocation & { envId: string }> = [];
    const ticketHandler = vi.fn(async () => ({ ticket: true }));
    const acp = createFakeAcpPipe({
      sessionIdPrefix: "sess-e2e", availableCommands: [{ name: "schedule" }, { name: "plan" }, { name: "grill-me" }, { name: "learn" }],
      onTurn: async (turn) => {
        if (turn.mcpUrl && turn.mcpAuth) {
          await callMcpJsonRpc(turn.mcpUrl, turn.mcpAuth, { jsonrpc: "2.0", id: 99, method: "tools/call", params: { name: "kulo_memory", arguments: { action: "retain", content: "暗号是蓝鲸" } } });
        }
        turn.emitThought("先记住暗号");
        turn.emitText("记好啦");
        setTimeout(() => turn.finish("end_turn"), 30);
      },
    });
    const svc = new ExternalAgentService({
      envId: "local", rootDir, projectRegistry: makeRegistry(rootDir), toolHandler: ticketHandler,
      mainBrainToolHandler: async (inv) => {
        receivedMainCalls.push(inv);
        return { ok: true, saved: true };
      },
      pipeFactory: acp.pipeFactory,
    });
    registerCleanup(() => svc.close());
    expect(isExternalAgentResponse(await svc.request(req))).toBe(true);
    const finalResp = await waitRunCompleted(svc, "req-e2e-7");
    expect(isExternalAgentResponse(finalResp)).toBe(true);
    expect(finalResp.run).toMatchObject({ state: "completed", sessionId: "sess-e2e-1", text: "记好啦", streamingThinking: "先记住暗号" });
    expect(finalResp.run.events.some((ev) => ev.type === "thought" && ev.text === "先记住暗号")).toBe(true);
    await waitFor(() => (receivedMainCalls.length > 0 ? true : undefined), 4_000);
    expect(ticketHandler).not.toHaveBeenCalled();
    expect(receivedMainCalls[0]).toMatchObject({ envId: "local", scopeKind: "main", conversationId: 7, turnToken: "turn-e2e-7", name: "kulo_memory", args: { action: "retain", content: "暗号是蓝鲸" } });

    expect(isExternalAgentRequest({ operation: "steer", runId: "mb-steer-1", prompt: "插句话：1+1=?" })).toBe(true);
    for (const bad of [{ operation: "steer", runId: "mb-steer-1", prompt: "" }, { operation: "steer", runId: "mb-steer-1", prompt: "bad\0text" }, { operation: "steer", runId: "__proto__", prompt: "hi" }, { operation: "steer", runId: "mb-steer-1", prompt: "hi", extra: 1 }]) {
      expect(isExternalAgentRequest(bad)).toBe(false);
    }

    const steerDir = useTempDir("kulo-env-steer-");
    const waitSessNew = deferred();
    const waitP1 = deferred();
    const steerAcp = createFakeAcpPipe({
      sessionIdPrefix: "sess-steer", availableCommands: [{ name: "plan" }],
      handlers: {
        "session/new": async (_msg, pipe) => {
          await waitSessNew.promise;
          pipe.emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-steer-1", update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "plan" }] } } });
          return { sessionId: "sess-steer-1", configOptions: [] };
        },
      },
      onTurn: (turn) => {
        if (steerAcp.seenPrompts.length === 1) {
          steerAcp.emitText("第一部分回答。", "sess-steer-1");
          waitP1.resolve();
        } else if (steerAcp.seenPrompts.length === 3) {
          steerAcp.emitText("\n\n插话1和插话2一并答复。", "sess-steer-1");
          turn.finish("end_turn");
        }
      },
    });
    const steerSvc = new ExternalAgentService({ envId: "local", rootDir: steerDir, projectRegistry: makeRegistry(steerDir), mainBrainToolHandler: async () => ({ ok: true }), pipeFactory: steerAcp.pipeFactory });
    registerCleanup(() => steerSvc.close());
    await steerSvc.request(runReq("main-brain-conv-9", "mb-steer-run-1", 9, "turn-steer-9", "第一句", "/"));
    const steerDuringStartup = steerSvc.request({ operation: "steer", runId: "mb-steer-run-1", prompt: "插话1" });
    waitSessNew.resolve();
    await waitP1.promise;
    await steerDuringStartup;
    await steerSvc.request({ operation: "steer", runId: "mb-steer-run-1", prompt: "插话2" });
    const steerDone = await waitRunCompleted(steerSvc, "mb-steer-run-1");
    expect(steerAcp.seenPrompts).toEqual(["第一句", "插话1", "插话2"]);
    expect(steerDone.run).toMatchObject({ state: "completed", text: "第一部分回答。\n\n插话1和插话2一并答复。" });
    await expect(steerSvc.request({ operation: "steer", runId: "mb-steer-run-1", prompt: "太晚了" })).rejects.toThrow(/no longer active/i);
  });
});

const fakeTicket = (id = "T-0001", status: TicketCardView["status"] = "queued") => ({
  id, title: "Test task", role: "coder", roleLabel: "Coder", status, envId: "local",
  executionDomain: "computer", workspaceDir: "/tmp/work", createdAt: 1, updatedAt: 1, accumulatedRunningMs: 0,
}) as unknown as TicketCardView;

const makeInv = (over: Partial<MainBrainMcpInvocation & { envId: string }> = {}): MainBrainMcpInvocation & { envId: string } => ({
  scopeKind: "main", envId: "local", runId: "run-1", taskId: "main-brain-conv-5", runEpoch: 1,
  cwd: "/tmp/main-brain-workspace", allowSubagents: false, conversationId: 5, turnToken: "turn-tok-valid",
  name: "kulo_tasks", args: { action: "status" }, ...over,
});

function createDispatchHarness(over: Partial<MainBrainMcpDispatchDeps> = {}) {
  const active: MainBrainAuthorizedTurn = { conversationId: 5, topicId: "topic-5", envId: "local", inputEntryIds: [41, 42], markPrivateHealth: vi.fn() };
  const dispatchSpy = vi.fn<MainBrainMcpDispatchDeps["dispatchTicketForModel"]>(async () => ({ ticket: fakeTicket("T-0042", "queued") }));
  const stopSpy = vi.fn<MainBrainMcpDispatchDeps["stopTicket"]>(async (id) => fakeTicket(id, "stopped"));
  const listSpy = vi.fn<MainBrainMcpDispatchDeps["listTickets"]>(async () => ({ tickets: [fakeTicket("T-0042", "running")] }));
  const recallSpy = vi.fn<MainBrainMcpDispatchDeps["memoryRecall"]>(async () => ({ items: [{ text: "Prefers dark mode" }] }));
  const retainSpy = vi.fn<MainBrainMcpDispatchDeps["memoryRetain"]>(async () => ({ ok: true }));
  const historySpy = vi.fn<MainBrainMcpDispatchDeps["historySearch"]>(async () => ({ hits: [{ entryId: 12, text: "Earlier note" }] }));
  const deps: MainBrainMcpDispatchDeps = {
    authorizeToolCall: vi.fn(({ envId, conversationId, turnToken }) =>
      envId === active.envId && conversationId === active.conversationId && turnToken === "turn-tok-valid" ? active : undefined),
    dispatchTicketForModel: dispatchSpy, stopTicket: stopSpy, listTickets: listSpy,
    memoryRecall: recallSpy, memoryRetain: retainSpy, historySearch: historySpy,
    redact: (text) => text.replaceAll("TOP_SECRET_CONN_VALUE", "[已隐藏]"), ...over,
  };
  const handle = createMainBrainMcpDispatcher(deps);
  const call = (name: MainBrainMcpInvocation["name"], args: Record<string, unknown>) => handle(makeInv({ name, args }));
  return { deps, dispatchSpy, stopSpy, listSpy, recallSpy, retainSpy, historySpy, handle, call };
}

describe("MainBrain MCP Dispatcher (main-brain-mcp-dispatch)", () => {
  it("enforces scope/turn auth, maps dispatch/memory/tasks with originTurn, blocks secrets, redacts output, and caps size", async () => {
    const { handle, call, deps, dispatchSpy, stopSpy, listSpy, recallSpy, retainSpy, historySpy } = createDispatchHarness();
    for (const bad of [
      makeInv({ turnToken: "expired-token" }), makeInv({ envId: "macbook" }),
      makeInv({ conversationId: 999 }), makeInv({ scopeKind: "ticket" as unknown as "main" }),
    ]) {
      await rejCode(handle(bad), "main_brain_scope_invalid");
    }
    const authOf = (envId: string, inputEntryIds: number[]) => createMainBrainMcpDispatcher({
      ...deps, authorizeToolCall: () => ({ conversationId: 5, topicId: "topic-5", envId, inputEntryIds, markPrivateHealth: noop }),
    });
    await rejCode(authOf("other-env", [41])(makeInv()), "main_brain_scope_invalid");
    await rejCode(authOf("local", [])(makeInv()), "main_brain_scope_invalid");
    await rejCode(handle(makeInv({ name: "kulo_apply_staged" as unknown as MainBrainMcpInvocation["name"] })), "main_brain_tool_unknown");
    expect(listSpy).not.toHaveBeenCalled();

    const dRes = await call("kulo_dispatch", {
      goal: "Run tests\nNo regressions", target_device: "macbook", project_id: "proj-1",
      agent: "codex-main", read_only: true, scope: "packages/hub/src", acceptance: "passes", attachments: ["att_1", "att_2"],
    });
    const passed: DispatchTicketInput = dispatchSpy.mock.calls[0]![0];
    expect([passed.originToolTaskId, passed.originConversationId, isTrustedManualDispatch(passed), isModelDispatch(passed)]).toEqual([undefined, 5, false, true]);
    expect(passed).toMatchObject({
      originTurn: { conversationId: 5, inputEntryIds: [41, 42] }, title: "Run tests",
      envId: "macbook", projectId: "proj-1", role: "codex-main", workspaceMode: "read_only",
      scope: "packages/hub/src", acceptance: "passes", attachmentIds: ["att_1", "att_2"],
    });
    expect(dRes).toMatchObject({ ticket: { id: "T-0042" } });
    await rejCode(call("kulo_dispatch", { goal: "Sneak", workspaceMode: "direct" }), "invalid_main_brain_tool_arguments");

    expect(await call("kulo_memory", { action: "recall", query: "theme", budget: "low" })).toEqual({ items: [{ text: "Prefers dark mode" }] });
    expect(recallSpy).toHaveBeenCalledWith("theme", "low");
    expect(await call("kulo_memory", { action: "history_search", query: "deploy" })).toEqual({ hits: [{ entryId: 12, text: "Earlier note" }] });
    expect(historySpy).toHaveBeenCalledWith(5, "deploy");
    expect(await call("kulo_memory", { action: "retain", content: "Concise summaries." })).toEqual({ ok: true });
    expect(retainSpy).toHaveBeenCalledWith("Concise summaries.");
    for (const secret of ["token TOP_SECRET_CONN_VALUE", "key sk-proj-abcdefghijklmnopqrstuvwxyz1234567890"]) {
      await rejCode(call("kulo_memory", { action: "retain", content: secret }), "main_brain_memory_secret");
    }
    expect(retainSpy).toHaveBeenCalledTimes(1);

    expect(await call("kulo_tasks", { action: "status" })).toMatchObject({ tickets: [{ id: "T-0042" }] });
    expect(listSpy).toHaveBeenCalledWith(5, undefined);
    expect(await call("kulo_tasks", { action: "status", task_id: "T-0042" })).toBeDefined();
    expect(listSpy).toHaveBeenCalledWith(5, "T-0042");
    await rejCode(call("kulo_tasks", { action: "stop" }), "invalid_main_brain_tool_arguments");
    expect(await call("kulo_tasks", { action: "stop", task_id: "T-0042" })).toMatchObject({ ticket: { id: "T-0042", status: "stopped" } });
    expect([stopSpy.mock.calls[0]![0], stopSpy.mock.calls[0]![3] as StopTicketOrigin])
      .toEqual(["T-0042", { conversationId: 5, originTurn: { conversationId: 5, inputEntryIds: [41, 42] } }]);
    for (const badAct of ["apply_staged", "approve", "close", "steer", "delete"]) {
      await rejCode(call("kulo_tasks", { action: badAct, task_id: "T-0042" }), "main_brain_task_action_denied");
    }

    const capped = createDispatchHarness({
      memoryRecall: async () => ({ note: "leaked TOP_SECRET_CONN_VALUE here" }),
      historySearch: async () => ({ blob: "中".repeat(MAIN_BRAIN_MCP_RESULT_MAX_BYTES) }),
    });
    expect(await capped.call("kulo_memory", { action: "recall", query: "t" })).toEqual({ note: "leaked [已隐藏] here" });
    await expect(capped.call("kulo_memory", { action: "history_search", query: "huge" })).rejects.toBeInstanceOf(MainBrainMcpDispatchError);
    await rejCode(capped.call("kulo_memory", { action: "history_search", query: "huge" }), "main_brain_result_too_large");
  });
});

const agClient = (envId: string, models: ExternalClientConnection["models"]): ExternalClientConnection =>
  ({ id: `antigravity:${envId}`, kind: "antigravity", envId, verifiedAt: 1, models, updatedAt: 1 });
const codexClient = (envId = "local"): ExternalClientConnection =>
  ({ id: `codex:${envId}`, kind: "codex", envId, verifiedAt: 1, models: [{ id: "gpt-5.4", name: "GPT-5.4", efforts: EFF4 }], updatedAt: 1 });

function baseSettingsDoc() {
  const doc = KuloSettingsDoc.definition.initial();
  doc.initialized = true;
  doc.roles = { coder: { id: "coder", label: "Coder", whenToUse: "Impl", prompt: "Work.", enabled: true, readOnly: false, allowSubagents: false, thinkingLevel: "auto" } };
  doc.model = {
    baseUrl: "https://api.openai.com/v1", apiMode: "openai-responses", defaultProvider: "api-openai", defaultModel: "gpt-5",
    thinkingLevel: "high", contextWindow: 256_000,
    compaction: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 24_000, backgroundTokens: 32_768 },
    customProviders: [
      { id: "api-openai", name: "OpenAI API", api: "openai-responses", baseUrl: "https://api.openai.com/v1", models: [{ id: "gpt-4o-mini", name: "GPT-4o mini" }, { id: "gpt-5", name: "GPT-5" }] },
      { id: "api-anthropic", name: "Claude API", api: "anthropic-messages", baseUrl: "https://api.anthropic.com", models: [{ id: "claude-sonnet-4", name: "Claude Sonnet 4" }] },
    ],
    gatewayDisabled: true,
  };
  return doc;
}

describe("mainBrain settings backend & Web provider options", () => {
  const multiClients: Record<string, ExternalClientConnection> = {
    "codex:local": codexClient(),
    "antigravity:linux": agClient("linux", [{ id: NEON, name: "Gemini 4 Neon", efforts: EFF3 }, { id: CARBON, name: "Gemini 4 Carbon", efforts: EFF3 }]),
    "antigravity:macmini": agClient("macmini", [
      { id: NEON, name: "Gemini 4 Neon", efforts: EFF4, isDefault: true },
      { id: OPUS, name: "Claude Opus 5.5", efforts: EFF3 },
      { id: FAST, name: "Fast", effortCapability: "unsupported" },
    ]),
  };

  it("parses, validates, persists, rolls back, clears, and tolerates detached mainBrain configs (B1)", () => {
    const pCfg = parseMainBrainConfig;
    const vCfg = validateMainBrainConfig;
    expect([pCfg(undefined), pCfg(null)]).toEqual([undefined, undefined]);
    expect(pCfg({ provider: " acp:antigravity ", modelId: " gemini-4-neon ", thinkingLevel: " xhigh " })).toEqual(mb(NEON, "xhigh"));
    expect(pCfg({ provider: AG_PROV, modelId: NEON })).toEqual(mb());
    for (const bad of [
      AG_PROV, [], mb("gpt-5", "medium", "openai"), mb("gpt-5", "medium", "acp:codex"),
      mb(""), mb("   "), mb("bad\nmodel"), mb(NEON, ""), mb(NEON, "auto"), mb(NEON, "bad level!"),
      { provider: AG_PROV, modelId: NEON, thinkingLevel: null }, { ...mb(NEON, "high"), extra: true },
    ]) {
      expect(() => pCfg(bad)).toThrow(SettingsUpdateError);
    }

    const valid = mb(NEON, "xhigh") as { provider: "acp:antigravity"; modelId: string; thinkingLevel: string };
    expect(() => vCfg(valid, undefined)).toThrow(AG_ERR);
    expect(() => vCfg(valid, { "codex:local": codexClient() })).toThrow(AG_ERR);
    expect(() => vCfg(valid, { "antigravity:local": agClient("local", []) })).not.toThrow();
    for (const ok of [valid, mb(CARBON, "high"), mb(FAST, "off")]) expect(() => vCfg(ok as typeof valid, multiClients)).not.toThrow();
    for (const [bad, msg] of [[mb("missing-model"), "Antigravity 客户端中不存在模型"], [mb(CARBON, "xhigh"), "不支持思考强度"], [mb(FAST, "high"), "不支持思考强度"]] as const) {
      expect(() => vCfg(bad as typeof valid, multiClients)).toThrow(msg);
    }

    const doc = baseSettingsDoc();
    doc.externalClients = multiClients;
    const upd = (patch: Record<string, unknown>) => applySettingsBlockUpdate(doc, "model", doc.revisions.model, patch);
    expect(() => upd({ defaultProvider: AG_PROV, defaultModel: NEON })).toThrow(SettingsUpdateError);
    const revBefore = doc.globalRevision;
    upd({ mainBrain: valid });
    expect(doc.model).toMatchObject({ mainBrain: valid, defaultProvider: "api-openai", defaultModel: "gpt-5", thinkingLevel: "high" });
    expect(toPublicSettingsView(doc, "/tmp/kulo-id").blocks.model.value.mainBrain).toEqual(valid);

    const rehydrated = structuredClone(doc);
    hydrateSettingsFromConfig(rehydrated, resolveHubConfig({ stateDir: "/tmp/kulo-test" }));
    expect(rehydrated.model).toMatchObject({ mainBrain: valid, defaultProvider: "api-openai", defaultModel: "gpt-5" });
    expect(doc.globalRevision).toBe(revBefore + 1);
    const rolled = structuredClone(doc);
    rollbackSettingsToSnapshot(rolled, doc.globalRevision, rolled.globalRevision);
    expect([rolled.model.mainBrain, rolled.model.defaultProvider, rolled.model.defaultModel]).toEqual([undefined, "api-openai", "gpt-5"]);

    upd({ mainBrain: null });
    expect([doc.model.mainBrain, doc.model.defaultProvider]).toEqual([undefined, "api-openai"]);
    upd({ mainBrain: mb(CARBON, "high") });
    upd({ defaultProvider: "api-anthropic", defaultModel: "claude-sonnet-4", thinkingLevel: "medium" });
    expect(doc.model).toMatchObject({ defaultProvider: "api-anthropic", defaultModel: "claude-sonnet-4" });
    expect(doc.model.mainBrain).toBeUndefined();

    upd({ mainBrain: mb() });
    delete doc.externalClients;
    const detachedView = toPublicSettingsView(doc, "/tmp/kulo-id");
    expect(detachedView.blocks.model.value.mainBrain?.modelId).toBe(NEON);
    hydrateSettingsFromConfig(doc, resolveHubConfig({ stateDir: "/tmp/kulo-test" }));
    upd({ ...detachedView.blocks.model.value, contextWindow: 128_000 });
    expect(doc.model).toMatchObject({ contextWindow: 128_000, mainBrain: { modelId: NEON } });
    expect(() => upd({ mainBrain: mb(NEON, "high") })).toThrow(AG_ERR);
    upd({ mainBrain: null, defaultProvider: "api-openai", defaultModel: "gpt-5" });
    expect(doc.model.mainBrain).toBeUndefined();
  });

  it("aggregates one Web provider group and builds clean bidirectional model patches", () => {
    const doc = baseSettingsDoc();
    doc.externalClients = multiClients;
    const apiVal = toPublicSettingsView(doc, "/tmp/kulo-id").blocks.model.value;
    const apiGroups = buildProviderModelGroups(apiVal, []);
    expect([buildAntigravityMainBrainGroup(undefined), buildAntigravityMainBrainGroup({ "codex:local": codexClient() })]).toEqual([undefined, undefined]);
    expect(withMainBrainProviderGroup(apiGroups, { "codex:local": codexClient() })).toEqual(apiGroups);
    expect(buildAntigravityMainBrainGroup(undefined, mb() as never))
      .toEqual({ providerId: MAIN_BRAIN_ANTIGRAVITY_PROVIDER_ID, label: MAIN_BRAIN_ANTIGRAVITY_LABEL, models: [] });

    const group = buildAntigravityMainBrainGroup(multiClients)!;
    expect(group).toMatchObject({ providerId: AG_PROV, label: "Antigravity" });
    expect(group.models.map((m) => m.id)).toEqual([NEON, CARBON, OPUS, FAST]);
    const neon = group.models.find((m) => m.id === NEON)!;
    expect([neon.supportedThinkingLevels, neon.thinkingLevels?.map((l) => l.id), neon.thinkingLevels?.map((l) => l.value)]).toEqual([EFF4, EFF4, EFF4]);
    expect(group.models.find((m) => m.id === OPUS)!.supportedThinkingLevels).toEqual(EFF3);
    expect(group.models.find((m) => m.id === FAST)).toMatchObject({ reasoning: false, supportedThinkingLevels: ["off"] });

    expect(pickDefaultMainBrainModel(group.models, multiClients)?.id).toBe(NEON);
    const nonDef = { "antigravity:macmini": agClient("macmini", [{ id: OPUS, name: "Claude Opus 5.5", efforts: EFF3 }, { id: NEON, name: "Gemini 4 Neon", efforts: EFF4 }]) };
    expect(pickDefaultMainBrainModel(buildAntigravityMainBrainGroup(nonDef)!.models, nonDef)?.id).toBe(NEON);

    const persist = (patch: Record<string, unknown>) => {
      const cur = toPublicSettingsView(doc, "/tmp/kulo-id").blocks.model;
      applySettingsBlockUpdate(doc, "model", cur.revision, {
        ...cur.value, defaultProvider: selectedDefaultProvider(cur.value), contextWindow: cur.value.contextWindow ?? 256_000,
        customProviders: cur.value.customProviders ?? [], ...patch,
      });
      return toPublicSettingsView(doc, "/tmp/kulo-id").blocks.model.value;
    };

    let cur = apiVal;
    let groups = withMainBrainProviderGroup(buildProviderModelGroups(cur, []), doc.externalClients, cur.mainBrain);
    expect(resolveActiveMainModelSelection(cur)).toEqual({ providerId: "api-openai", modelId: "gpt-5", thinkingLevel: "high", isMainBrain: false });

    const toAg = buildMainProviderChangePatch(cur, AG_PROV, groups, doc.externalClients);
    expect(toAg).toEqual({ mainBrain: mb(NEON, "high") });
    expect(["defaultProvider" in toAg!, "defaultModel" in toAg!]).toEqual([false, false]);
    cur = persist(toAg!);
    expect(resolveActiveMainModelSelection(cur)).toEqual({ providerId: AG_PROV, modelId: NEON, thinkingLevel: "high", isMainBrain: true });

    cur = persist(buildMainThinkingChangePatch(cur, "xhigh"));
    expect([cur.mainBrain?.thinkingLevel, cur.thinkingLevel]).toEqual(["xhigh", "high"]);

    groups = withMainBrainProviderGroup(buildProviderModelGroups(cur, []), doc.externalClients, cur.mainBrain);
    const modPatch = buildMainModelChangePatch(cur, OPUS, groups);
    expect(modPatch).toEqual({ mainBrain: mb(OPUS) });
    cur = persist(modPatch!);
    expect(cur).toMatchObject({ defaultProvider: "api-openai", defaultModel: "gpt-5" });

    const back = buildMainProviderChangePatch(cur, "api-openai", groups, doc.externalClients);
    expect(back).toEqual({ mainBrain: null, defaultProvider: "api-openai", defaultModel: "gpt-5", thinkingLevel: "high" });
    cur = persist(back!);
    expect([cur.mainBrain, resolveActiveMainModelSelection(cur).isMainBrain]).toEqual([undefined, false]);

    cur = persist(buildMainProviderChangePatch(cur, AG_PROV, groups, doc.externalClients)!);
    cur = persist(buildMainProviderChangePatch(cur, "api-anthropic", groups, doc.externalClients)!);
    expect([cur.mainBrain, cur.defaultProvider, cur.defaultModel]).toEqual([undefined, "api-anthropic", "claude-sonnet-4"]);

    cur = persist(buildMainProviderChangePatch(cur, AG_PROV, groups, doc.externalClients)!);
    cur = persist(buildMainProviderChangePatch(cur, "", groups, doc.externalClients)!);
    expect([cur.mainBrain, cur.defaultProvider, cur.defaultModel]).toEqual([undefined, "", ""]);

    const emptyAg = { "antigravity:local": agClient("local", []) };
    expect(buildMainProviderChangePatch(apiVal, AG_PROV, withMainBrainProviderGroup(buildProviderModelGroups(apiVal, []), emptyAg), emptyAg)).toBeNull();
  });
});

const CARD_SPEC = {
  root: "root",
  elements: {
    root: { type: "Card", props: { title: "Deploy" }, children: ["btn"] },
    btn: { type: "Button", props: { label: "Approve", actionId: "approve" } },
  },
};

const computerEnv = (id: string, name: string, rootDir: string, kind: "local" | "reverse-ws" = "local"): EnvNodeDescriptor =>
  makeEnvDescriptor({
    id, name, kind, rootDir,
    platform: process.platform === "win32" ? "win32" : "darwin",
    capabilities: ["shell", "files", "worker-isolation", "trusted-host-v1"],
  });

const mkClient = (kind: "codex" | "antigravity", envId = "local") =>
  ({ id: `${kind}:${envId}`, kind, envId, label: kind, verifiedAt: Date.now(), command: kind }) as unknown as ExternalClientConnection;

async function appendWritten(conv: Conversation, requestId: string, entry: { kind: string; data?: Record<string, unknown>; model?: unknown[] }) {
  const prevMax = Number((await conv.entries({ order: "descending" }, 1, undefined, ctx)).items[0]?.id ?? 0);
  await (await conv.submit({ type: "write", requestId, entry: entry as never }, ctx)).wait(ctx);
  const after = await conv.entries({ minEntryId: (prevMax + 1) as EntryId }, 20, undefined, ctx);
  const created = after.items.find((e) => Number(e.id) > prevMax && e.kind === entry.kind);
  if (!created) throw new Error(`Expected written ${entry.kind}`);
  return Number(created.id);
}

type UserSrc = { deviceId: string; name: string; kind: "computer" | "android" | "ios" | "watchos" };
const appendUser = (conv: Conversation, text: string, requestId: string, source?: UserSrc) =>
  appendWritten(conv, requestId, {
    kind: KuloUserEntry.kind,
    data: { kuloContentVersion: 1, text, attachments: [], requestId, ...(source ? { source } : {}), createdAt: Date.now() },
    model: [{ role: "user", content: text, timestamp: Date.now() }],
  });

async function setMainBrainMode(harness: Harness, active: boolean) {
  await harness.commit(async (tx) => {
    const doc = await tx.doc(KuloSettingsDoc);
    if (active) doc.model.mainBrain = mb();
    else delete doc.model.mainBrain;
  }, ctx);
}

const readContextOnly = async (conv: Conversation) =>
  (await conv.entries({ order: "ascending" }, 100, undefined, ctx)).items.filter(
    (e) => CoordinatorEventEntry.is(e) && (e.data as Record<string, unknown>)?.contextOnly === true,
  );

async function createHubTestCtx(opts: {
  roles?: Record<string, RolePreset>;
  externalClients?: Record<string, ExternalClientConnection>;
  mockEnvs?: boolean;
  mainBrain?: boolean;
} = {}) {
  let apiCalls = 0;
  const fx = await createHubFixture({
    prefix: "kulo-mbp-", provider: "mbp-test", modelId: "mbp-model", enableLocalEnv: true,
    config: { inlineDispatchWaitMs: 0 },
    respond: () => {
      apiCalls += 1;
      return textTurn("API reply");
    },
  });
  const { hub, identityDir, localEnvRoot } = fx;
  fs.writeFileSync(path.join(identityDir, "identity-agreement.md"), "# Test Identity\n");

  if (opts.mockEnvs !== false) {
    const localEnv = computerEnv(hub.envManager.localEnvId, "MacMini", localEnvRoot, "local");
    const envs = [localEnv, computerEnv("macbook", "MacBookPro", useTempDir("kulo-b4-remote-"), "reverse-ws")];
    vi.spyOn(hub.envManager, "listEnvs").mockImplementation(() => structuredClone(envs));
    vi.spyOn(hub.envManager, "getEnvDescriptor").mockImplementation((id) => envs.find((e) => e.id === id));
    vi.spyOn(hub.envManager, "isLocalEnv").mockImplementation((id) => id === localEnv.id || id === "local");
    vi.spyOn(hub.envManager, "pickDefaultWorkerEnvId").mockReturnValue(localEnv.id);
    vi.spyOn(hub.envManager, "pickDefaultEnvId").mockReturnValue(localEnv.id);
    vi.spyOn(hub.envManager, "createWorkerExecutionEnv").mockImplementation(() => ({}) as never);
  }
  await hub.harness.commit(async (tx) => {
    const doc = await tx.doc(KuloSettingsDoc);
    if (opts.roles) doc.roles = { ...doc.roles, ...opts.roles };
    if (opts.externalClients) doc.externalClients = { ...(doc.externalClients ?? {}), ...opts.externalClients };
  }, ctx);
  if (opts.mainBrain) await setMainBrainMode(hub.harness, true);

  const liveSettings = new LiveSettingsStore(hub.config, identityDir);
  liveSettings.hydrate(JSON.parse(JSON.stringify(await hub.harness.snapshot(KuloSettingsDoc, ctx))));
  const runtimeGates: HubRuntimeGates = {
    isClosed: () => false, isRecovering: () => false, isHandoverBarrierActive: () => false,
    resumeIfNotRecovering: () => hub.harness.resume(), broadcastTickets: asyncNoop, recordTicketOutwardAction: asyncNoop,
  };
  const turnContext = new TurnContextReader(hub.harness);
  const workerTicketTask = createWorkerTicketTask({ onRun: asyncNoop } as never);
  const ticketDispatch = new TicketDispatchService({
    harness: hub.harness, getRootConversation: () => hub.rootConversation, inlineDispatchWaitMs: 0,
    envManager: hub.envManager, projects: hub.projects, uploads: hub.uploads,
    connectionManager: hub.connectionManager, liveSettings, runtimeGates,
    inlineWaiters: new InlineDispatchWaiters(), turnContext,
    workerOps: {
      workerTicketTask,
      resolveWorkerAgent: () => ({ model: { provider: "mbp-test", modelId: "mbp-model" }, thinkingLevel: "off" }),
      workerTools: () => ({ extensions: [], tools: [] }),
      discardTicketStagedWorkspace: asyncNoop,
    },
  });
  const makeControl = (hostActions: TicketControlPorts["hostActions"] = { execDeps: () => ({}) as never }) =>
    new TicketControlService({
      harness: hub.harness, envManager: hub.envManager, projects: hub.projects, uploads: hub.uploads,
      connectionManager: hub.connectionManager, actionConfirmations: hub.actionConfirmations, uiCards: hub.uiCards,
      liveSettings, delivery: new HubDeliveryCoordinator(hub.harness), runtimeGates,
      ports: {
        turnContext, watchdog: { untrack: noop }, computer: { clearHandoff: noop }, hostActions,
        stagedApply: { discardTicketStagedWorkspace: asyncNoop }, ticketDispatch,
        reconciler: { isParking: () => false, releaseTicketExecution: async () => ({ cleanupPending: false }), queueEnvReconcile: asyncNoop } as never,
        mediaJobs: () => ({ list: async () => [], stop: asyncNoop }) as never, workerTicketTask, transcribeVoiceAsset: asyncNoop,
      },
    });
  return { hub, localEnvRoot, liveSettings, runtimeGates, turnContext, workerTicketTask, ticketDispatch, makeControl, getApiCalls: () => apiCalls };
}

async function createWakeHarness(mainBrainActive: boolean) {
  let apiCalls = 0;
  const scripted = createScriptedModels({
    provider: "b6-api", modelId: "b6-model",
    respond: () => {
      apiCalls += 1;
      return textTurn("[COORDINATOR_OK]");
    },
  });
  const clock = { at: Date.UTC(2026, 11, 4, 10) };
  let harness!: Harness;
  const scheduler = new MainCheckinScheduler({
    get harness() {
      return harness;
    },
    now: () => clock.at, isClosed: () => false, isRecovering: () => false, canMutateState: () => true,
    redact: (t) => t, ensureConversationWatched: vi.fn(), resumeIfNotRecovering: () => harness.resume(),
  });
  const registry = createRegistry();
  registry.install(scheduler.extension);
  harness = await Harness.open(new MemoryStorage(), { models: scripted.models, registry, now: () => clock.at, onWake: noop }, ctx);
  registerCleanup(async () => {
    scheduler.close();
    await harness.close(ctx);
  });
  const root = await harness.root(ctx, { agent: { model: { provider: "b6-api", modelId: "b6-model" } } });
  await harness.commit(async (tx) => {
    ensureDefaultRootTopic(await tx.doc(KuloStateDoc));
    const a = await tx.doc(AssistantDoc);
    ensureAssistantState(a);
    a.enabled = true;
    a.spark = { enabled: true };
  }, ctx);
  await setMainBrainMode(harness, mainBrainActive);
  const wakeSvc = new AssistantProactiveWakeService({
    harness, now: () => clock.at, agentName: () => "Kulo", redact: (s) => s,
    canMutateState: () => true, isVoiceCallActive: () => false, shouldSkipCloudWake: async () => false,
    queueChat: async (_t, fn) => fn(), resolveWatchedTopic: async (topicId) => ({ topicId, conversation: root }),
    resumeIfNotRecovering: () => harness.resume(), onItemsChanged: vi.fn(), onTopicsChanged: vi.fn(), emitNotification: vi.fn(),
  });
  registerCleanup(() => wakeSvc.close());
  return { harness, root, scheduler, clock, wakeSvc, getApiCalls: () => apiCalls };
}

const makeWakeInput = (at: number, id: string, title: string, summary: string) => ({
  situationId: `sit-${id}`, situationKey: `spark:${id}`, title, summary, isCritical: false, matchedRules: [], priorUpdatedAt: 0,
  digest: { id: `dig-${id}`, appId: "spark", appLabel: "Spark", category: "message", urgency: "high", digest: summary, eventCount: 1, startAt: at, endAt: at, createdAt: at } as never,
  events: [{ title, body: summary, occurredAt: at }] as never,
});

describe("B4: Model Dispatch Provenance (originTurn)", () => {
  it("validates originTurn bounds and sets trustedManual=false in resolveDispatchAgentAndEnv", () => {
    expect([isTrustedManualDispatch({}), isModelDispatch({}), hasModelDispatchOrigin({})]).toEqual([true, false, false]);
    const originTurn = { conversationId: 3, inputEntryIds: [12, 10, 12] };
    expect([isTrustedManualDispatch({ originTurn }), isModelDispatch({ originTurn }), hasModelDispatchOrigin({ originTurn }), isTrustedManualDispatch({ originToolTaskId: 7 })])
      .toEqual([false, true, true, false]);

    expect(normalizeModelOriginTurn(originTurn, 3)).toEqual({ conversationId: 3, inputEntryIds: [10, 12] });
    expect(() => normalizeModelOriginTurn(originTurn, 4)).toThrow(/当前会话不一致/);
    expect(() => normalizeModelOriginTurn(originTurn, 3, 99)).toThrow(/不能同时指定/);
    for (const [bad, pat] of [
      [{ conversationId: 3, inputEntryIds: [] }, /缺少有效输入消息/],
      [{ conversationId: 0, inputEntryIds: [1] }, /来源会话无效/],
      [{ conversationId: 3, inputEntryIds: [-1] }, /无效消息编号/],
      [{ conversationId: 3, inputEntryIds: Array.from({ length: MAX_ORIGIN_TURN_INPUT_ENTRY_IDS + 1 }, (_, i) => i + 1) }, /缺少有效输入消息/],
    ] as const) {
      expect(() => normalizeModelOriginTurn(bad)).toThrow(pat);
    }

    const mkEnt = (id: number, kind: string, data: Record<string, unknown>) =>
      ({ id: id as EntryId, conversationId: 3, kind, data }) as unknown as EntryRecord;
    const internal = mkEnt(5, WorkerRecoveryEntry.kind, { ticketId: "T-0001" });
    const uA = mkEnt(6, KuloUserEntry.kind, { text: "a" });
    const uB = mkEnt(7, KuloUserEntry.kind, { text: "b" });
    expect(selectOriginTurnControlInputs([internal, uA, uB]).map((e) => Number(e.id))).toEqual([7, 6]);
    expect(selectOriginTurnControlInputs([internal]).map((e) => Number(e.id))).toEqual([5]);

    const localEnv = computerEnv("local", "MacMini", useTempDir("kulo-b4-plan-l-"), "local");
    const envs = [localEnv, computerEnv("macbook", "MacBookPro", useTempDir("kulo-b4-plan-m-"), "reverse-ws")];
    const codexClient = mkClient("codex");
    const directRoleId = directExternalClientRoleId(codexClient.id);
    const activeRoles: Record<string, RolePreset> = {
      coder: { id: "coder", label: "Coder", prompt: "code", enabled: true, dispatchPolicy: { defaultFor: ["coding"] } } as RolePreset,
      researcher: { id: "researcher", label: "Researcher", prompt: "research", enabled: true } as RolePreset,
    };
    const baseParams = { commandId: "cmd-plan", title: "Inspect", goal: "Inspect", scope: "Read", role: directRoleId, taskKind: "coding" as const, envId: "local" };
    const sender = { source: undefined, targetDeviceId: undefined, requestId: undefined, text: "帮我看一下代码" };
    const getEnv = (id: string) => envs.find((e) => e.id === id);
    const domain = resolveDispatchDomain({
      params: baseParams, sender, dispatchSource: {}, inputAttachmentIds: [], priorUserTurns: [],
      envs, activeRoles, getEnvDescriptor: getEnv,
    });
    const planArgs = {
      domain, inputs: [], dispatchSource: {}, envs, localEnvId: "local", localEnv, activeRoles,
      activeExternalClients: { [codexClient.id]: codexClient }, getEnvDescriptor: getEnv,
      isLocalEnv: (id: string) => id === "local", pickDefaultWorkerEnvId: () => "local",
    };

    expect(() => resolveDispatchAgentAndEnv({
      ...planArgs, params: { ...baseParams, originTurn: { conversationId: 1, inputEntryIds: [10] } }, modelDispatch: true, sender,
    })).toThrow(/仅在用户显式指定时直接调用/);
    const manual = resolveDispatchAgentAndEnv({ ...planArgs, params: baseParams, modelDispatch: false, sender: { ...sender, text: undefined } });
    expect([manual.routing, manual.routingEnv]).toEqual([expect.objectContaining({ role: directRoleId, source: "manual" }), "local"]);
  });

  it("enforces upload scope, agent intent, sender-device routing, contextual boundaries, and recovery/auto-stop guards", async () => {
    const codexClient = mkClient("codex");
    const directRoleId = directExternalClientRoleId(codexClient.id);
    const codexRole = {
      id: "codex-worker", label: "Codex", prompt: "Use codex", enabled: true, externalClientId: codexClient.id,
      external: { kind: "codex", envId: "local", command: "codex", verifiedAt: Date.now() },
    } as unknown as RolePreset;
    const fx = await createHubTestCtx({ roles: { "codex-worker": codexRole }, externalClients: { [codexClient.id]: codexClient } });
    const { hub, ticketDispatch } = fx;
    const ticketControl = fx.makeControl();
    const dModel = (commandId: string, conversationId: number, inputEntryIds: number[], ex: Record<string, unknown> = {}) =>
      ticketDispatch.dispatchTicketForModel({ commandId, title: "T", goal: "G", scope: "S", originTurn: { conversationId, inputEntryIds }, ...ex } as never, ctx);
    const dManual = (commandId: string, originConversationId: number, ex: Record<string, unknown> = {}) =>
      ticketDispatch.dispatchTicket({ commandId, title: "T", goal: "G", scope: "S", originConversationId, ...ex } as never, ctx);
    const newConv = () => hub.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);

    const [convA, convB] = [await newConv(), await newConv()];
    const [convAId, convBId] = [Number(convA.id), Number(convB.id)];
    const entryB = await appendUser(convB, "请分析附件里的日志", "req-b-1");
    const saveBound = (name: string, cid: number) => {
      const u = hub.uploads.saveUpload({ name, mimeType: "text/plain", bytes: Buffer.from(name), ownerId: `agent:${cid}` });
      hub.uploads.bindAttachments([u.id], `conversation:${cid}`, `agent:${cid}`);
      return u;
    };
    const [foreignUp, ownedUp] = [saveBound("secret-a.txt", convAId), saveBound("allowed-b.txt", convBId)];
    await rejCode(dModel("cmd-up-foreign", convBId, [entryB], { attachmentIds: [foreignUp.id] }), "attachment_forbidden", 403);
    expect((await dModel("cmd-up-owned", convBId, [entryB], { attachmentIds: [ownedUp.id] })).ticket.id).toMatch(/^T-/);
    expect((await dManual("cmd-up-manual", convBId, { attachmentIds: [foreignUp.id] })).id).toMatch(/^T-/);

    const conv = hub.rootConversation;
    const convId = Number(conv.id);
    const e1 = await appendUser(conv, "check build log", "req-intent-1");
    await rejCode(dModel("cmd-uninvited", convId, [e1], { role: directRoleId }), "direct_client_explicit_only");
    const manDirect = await dManual("cmd-man-direct", convId, { role: directRoleId });
    expect([manDirect.role, (await hub.harness.snapshot(KuloStateDoc, ctx))?.tickets[manDirect.id]?.agentAssignment?.source])
      .toEqual([directRoleId, "manual"]);

    const e2 = await appendUser(conv, "请用 Codex 重构登录", "req-intent-2");
    await appendUser(conv, "chat only", "req-intent-3");
    const routed = await dModel("cmd-explicit-codex", convId, [e2], { role: "coder" });
    expect(routed.ticket.role).toBe("codex-worker");
    expect((await hub.harness.snapshot(KuloStateDoc, ctx))?.tickets[routed.ticket.id]?.agentAssignment)
      .toMatchObject({ agentId: "codex-worker", source: "explicit", sourceEntryId: e2 });

    const convS = await newConv();
    const convSId = Number(convS.id);
    const macSrc: UserSrc = { deviceId: "macbook", name: "MacBookPro", kind: "computer" };
    const localSrc: UserSrc = { deviceId: "local", name: "MacMini", kind: "computer" };
    const eMac = await appendUser(convS, "检查本机桌面日志", "req-sender-mac", macSrc);
    const eOther = await appendUser(convA, "other-conv", "req-other-conv");
    await rejCode(dModel("cmd-mismatch", convSId, [eMac], { originConversationId: convAId }), "origin_turn_conversation_mismatch", 409);
    await rejCode(resolveOriginTurnControlInputs(hub.harness, { conversationId: convSId, inputEntryIds: [eOther] }, ctx), "origin_turn_entries_missing", 409);
    const asstId = await appendWritten(convS, "req-asst-only", { kind: AssistantEntry.kind, model: [textTurn("hi")] });
    await rejCode(resolveOriginTurnControlInputs(hub.harness, { conversationId: convSId, inputEntryIds: [asstId] }, ctx), "agent_assignment_source_missing", 409);

    await rejCode(dModel("cmd-conflict", convSId, [eMac], { envId: "local" }), "source_device_conflict", 409);
    const toSender = await dModel("cmd-sender-ok", convSId, [eMac]);
    expect([toSender.ticket.envId, (await hub.harness.snapshot(KuloStateDoc, ctx))?.tickets[toSender.ticket.id]?.envBinding])
      .toEqual(["macbook", "sender_local"]);
    const eLocal = await appendUser(convS, "看这里的文件", "req-sender-local", localSrc);
    await rejCode(dModel("cmd-ambig", convSId, [eMac, eLocal]), "source_device_ambiguous", 409);
    expect((await dModel("cmd-disamb", convSId, [eMac, eLocal], { sourceRequestId: "req-sender-mac" })).ticket.envId).toBe("macbook");

    const convCtx = await newConv();
    const convCtxId = Number(convCtx.id);
    const tA = await appendUser(convCtx, "run tests", "req-ctx-1", localSrc);
    const tB = await appendUser(convCtx, "在 MacBookPro 上查配置", "req-ctx-2", localSrc);
    const tC = await appendUser(convCtx, "check build", "req-ctx-3", localSrc);
    await rejCode(dModel("cmd-ctx-a", convCtxId, [tA], { envId: "macbook" }), "source_device_conflict", 409);
    expect(tB).toBeGreaterThan(tA);
    expect((await dModel("cmd-ctx-c", convCtxId, [tC], { envId: "macbook" })).ticket.envId).toBe("macbook");

    const convRec = await newConv();
    const convRecId = Number(convRec.id);
    const [first, second] = [await dManual("cmd-seed-1", convRecId), await dManual("cmd-seed-2", convRecId)];
    const startedAt = Date.now();
    await hub.harness.commit(async (tx) => {
      const f = ((await tx.doc(KuloStateDoc)) as KuloDurableState).tickets[first.id]!;
      f.status = "failed";
      f.recovery = { state: "recovering", attempts: 0, startedAt, deadlineAt: startedAt + 600_000, nextAttemptAt: startedAt + 60_000, rootTicketId: f.id };
    }, ctx);
    const recId = await appendWritten(convRec, "req-recovery-turn", {
      kind: WorkerRecoveryEntry.kind, data: { ticketId: first.id, rootTicketId: first.id, startedAt, attempt: 0, runEpoch: 1 },
      model: [{ role: "user", content: "[KULO_WORKER_RECOVERY]", timestamp: Date.now() }],
    });
    const recTurn = { conversationId: convRecId, inputEntryIds: [recId] };
    await rejCode(dModel("cmd-rec-sched", convRecId, [recId], { executeAt: new Date(Date.now() + 3600_000).toISOString(), supersedes: [{ ticketId: first.id, reason: "retry" }] }), "recovery_schedule_denied", 403);
    await expect(dModel("cmd-rec-nosup", convRecId, [recId])).rejects.toThrow(/替代方案必须关联原任务/);
    await rejCode(ticketControl.stopTicket(first.id, "Stop", ctx, "cmd-rec-stop", { originTurn: recTurn }), "recovery_stop_denied", 409);
    await expect(ticketControl.closeTicket({ commandId: "cmd-rec-close", ticketId: first.id, kind: "abandoned", reason: "give up", originTurn: recTurn }, ctx)).rejects.toThrow(/未解决的失败不能在自动恢复中忽略/);
    await expect(ticketControl.steerTicket({ commandId: "cmd-rec-steer", ticketId: second.id, text: "Continue", originTurn: recTurn }, ctx)).rejects.toThrow(/自动恢复只能推进当前失败任务/);

    const autoId = await appendWritten(convRec, "req-auto-wake", {
      kind: CoordinatorEventEntry.kind, data: { eventKind: "assistant_proactive_wake", wakeId: "wake-1", createdAt: Date.now() },
      model: [{ role: "user", content: "[KULO_PROACTIVE_WAKE]", timestamp: Date.now() }],
    });
    await rejCode(ticketControl.stopTicket(second.id, "Auto", ctx, "cmd-auto-stop", { originTurn: { conversationId: convRecId, inputEntryIds: [autoId] } }), "automatic_stop_denied", 409);
    const userStopId = await appendUser(convRec, "stop task", "req-user-stop");
    expect((await ticketControl.stopTicket(second.id, "User", ctx, "cmd-user-stop-ok", { originTurn: { conversationId: convRecId, inputEntryIds: [autoId, userStopId] } })).status).toBe("stopped");
  });
});

describe("B6: Async Wake Gate for ACP Main Brain", () => {
  it("gates orchestrator wakes, relays check-in/proactive/worker events into ACP delta, routes UI cards, and preserves API mode wakes", async () => {
    const state = {
      topics: { root: { conversationId: 1 }, t1: { conversationId: 2 } },
      conversationToTopic: { "1": "root", "2": "t1" }, conversationToTicket: { "10": "T-0001" }, conversationToSubagent: { "11": "sub-1" },
    };
    expect([
      shouldSubmitAsContextOnlyWrite(false, 1, state), shouldSubmitAsContextOnlyWrite(true, 1, state),
      shouldSubmitAsContextOnlyWrite(true, 2, state), shouldSubmitAsContextOnlyWrite(true, 10, state),
      shouldSubmitAsContextOnlyWrite(true, 11, state),
    ]).toEqual([false, true, true, false, false]);
    const draft = buildContextOnlyWriteEntry("[KULO_TEST_WAKE]", CoordinatorEventEntry.kind, { eventKind: "assistant_proactive_wake" });
    expect(draft).toMatchObject({ kind: CoordinatorEventEntry.kind, data: { contextOnly: true } });
    expect(draft.model).toHaveLength(1);

    const fxAcp = await createWakeHarness(true);
    const convId = Number(fxAcp.root.id);
    const checkin = await fxAcp.scheduler.create({
      domain: "general", topicId: "root", boundConversationId: convId, enabled: true,
      title: "Morning review", instruction: "Check open items", schedule: { kind: "interval", everySeconds: 1800 },
    });
    fxAcp.clock.at += 1800 * 1000;
    fxAcp.harness.resume();
    await vi.waitFor(async () => expect((await readContextOnly(fxAcp.root)).some((e) => e.data.eventKind === "main_scheduled_checkin" && e.data.checkinId === checkin.id)).toBe(true), { timeout: 3_000 });
    expect((await fxAcp.wakeSvc.executeWake(makeWakeInput(fxAcp.clock.at, "acp-1", "Build finished", "CI failed"))).status).toBe("woken");

    const relayEntry = { kind: WorkerRelayEntry.kind, data: { ticketId: "T-0099", title: "Run tests", role: "coder", state: "ready", summary: "all passed", deliverable: null, question: null } };
    const subRelay = (content: unknown) => fxAcp.harness.commit((tx) => submitAutomaticChatInput(tx, fxAcp.root, {
      type: "input", whenBusy: "followUp", requestId: "kulo:worker-relay:T-0099:1", content: content as never, entry: relayEntry,
    }), ctx);
    expect(await subRelay([{ type: "text", text: "[KULO_WORKER_RELAY] Task T-0099 completed." }, { type: "text", text: "Summary: all passed." }])).toBeDefined();
    expect(await subRelay("[KULO_WORKER_RELAY] duplicate")).toBeUndefined();

    fxAcp.harness.resume();
    await new Promise((r) => setTimeout(r, 80));
    expect([fxAcp.getApiCalls(), (await fxAcp.harness.inspect(ctx)).tasks.filter((t) => t.name === "pi.generation").length]).toEqual([0, 0]);

    const written = await readContextOnly(fxAcp.root);
    expect(written.map((e) => e.data.eventKind)).toEqual(expect.arrayContaining(["main_scheduled_checkin", "assistant_proactive_wake"]));
    const relayWritten = written.find((e) => e.data.sourceEntryKind === WorkerRelayEntry.kind)!;
    expect(relayWritten.data).toMatchObject({ sourceEntryKind: WorkerRelayEntry.kind, ticketId: "T-0099" });
    const relayContent = (relayWritten.model?.[0] as { content?: string } | undefined)?.content ?? "";
    expect([relayContent.includes("[KULO_WORKER_RELAY] Task T-0099 completed."), relayContent.includes("Summary: all passed.")]).toEqual([true, true]);
    expect(extractDisplayMessages((await fxAcp.root.entries({ order: "ascending" }, 100, undefined, ctx)).items, fxAcp.root.id)).toHaveLength(0);

    const capturedPrompts: string[] = [];
    const localEnv = computerEnv("local", "MacMini", "/tmp", "local");
    const agyClient = mkClient("antigravity");
    const runner = new MainBrainAcpRunner({
      harness: fxAcp.harness,
      envManager: {
        localEnvId: "local", listEnvs: () => [localEnv], getEnvDescriptor: (id) => (id === "local" ? localEnv : undefined),
        requestExternalAgent: async (_envId: string, req: ExternalAgentRequest): Promise<ExternalAgentResponse> => {
          if (req.operation === "run") capturedPrompts.push(req.prompt);
          return {
            type: "run",
            run: { id: req.operation === "run" ? req.requestId : "run", taskId: req.operation === "run" ? req.taskId : "t", runEpoch: req.operation === "run" ? req.runEpoch : 1, state: "completed", text: "收到。", sessionId: "acp-sess-1", events: [] } as never,
          };
        },
      },
      getSettings: () => ({
        model: { defaultProvider: "b6-api", defaultModel: "b6-model", thinkingLevel: "medium", mainBrain: mb() },
        roles: {}, externalClients: { [agyClient.id]: agyClient }, presentation: { agentName: "Kulo" },
      }),
      listProjects: async () => [], readIdentity: async () => ({}), onLiveChange: noop, pollIntervalMs: 10,
    });
    registerCleanup(() => runner.close());

    const userId = await appendUser(fxAcp.root, "最近有什么新提醒吗？", "req-next-user");
    await runner.enqueueTurn({ topicId: "root", conversationId: convId, inputEntryId: userId, promptText: "最近有什么新提醒吗？", requestId: "req-next-user" }).done;
    expect(capturedPrompts).toHaveLength(1);
    for (const s of ["[系统事件]", "[KULO_MAIN_CHECKIN]", "[KULO_ASSISTANT_WAKE]", "最近有什么新提醒吗？"]) {
      expect(capturedPrompts[0]).toContain(s);
    }

    const showAndSub = async (ui: KuloUiCards, cid: number, callId: string, commandId: string) => {
      const c = await ui.show({ title: "Confirm", fallbackText: "Confirm?", spec: CARD_SPEC, actions: [{ id: "approve", label: "Approve", kind: "submit" }] }, { conversationId: cid, callId, topicId: "root" });
      const args = { commandId, cardId: c.cardId, revision: c.revision, actionId: c.actions[0]!.id, values: {} };
      return { first: await ui.submit(args, { conversationId: cid }), args };
    };
    const onAcpCard = vi.fn();
    const uiAcp = new KuloUiCards({ harness: fxAcp.harness, isAcpMainBrainActive: () => true, onAcpMainBrainCardTurn: onAcpCard });
    const subAcp = await showAndSub(uiAcp, convId, "call-card-1", "cmd-card-acp-1");
    expect([subAcp.first.status, (await uiAcp.submit(subAcp.args, { conversationId: convId })).deduplicated]).toEqual(["submitted", true]);
    fxAcp.harness.resume();
    await new Promise((r) => setTimeout(r, 80));
    expect([fxAcp.getApiCalls(), onAcpCard.mock.calls.length]).toEqual([0, 1]);
    const payload = onAcpCard.mock.calls[0]![0];
    expect(payload).toMatchObject({ topicId: "root", conversationId: convId, requestId: `kulo:ui-action:${convId}:cmd-card-acp-1`, inputEntryId: expect.any(Number), promptText: expect.stringContaining('"type":"kulo.ui.action"') });
    const afterCard = (await fxAcp.root.entries({ order: "ascending" }, 100, undefined, ctx)).items;
    expect(afterCard.find((e) => KuloUserEntry.is(e) && Number(e.id) === payload.inputEntryId)?.model?.[0]?.role).toBe("user");

    const fxApi = await createWakeHarness(false);
    expect((await fxApi.wakeSvc.executeWake(makeWakeInput(fxApi.clock.at, "api-1", "API alert", "Normal"))).status).toBe("woken");
    await vi.waitFor(() => expect(fxApi.getApiCalls()).toBeGreaterThanOrEqual(1), { timeout: 4_000 });
    const apiWake = (await fxApi.root.entries({ order: "ascending" }, 50, undefined, ctx)).items
      .find((e) => CoordinatorEventEntry.is(e) && e.data.eventKind === "assistant_proactive_wake");
    expect(apiWake).toBeDefined();
    expect((apiWake!.data as Record<string, unknown>).contextOnly).toBeUndefined();

    const callsBefore = fxApi.getApiCalls();
    const onAcpApi = vi.fn();
    await showAndSub(new KuloUiCards({ harness: fxApi.harness, isAcpMainBrainActive: () => false, onAcpMainBrainCardTurn: onAcpApi }), Number(fxApi.root.id), "call-card-api-1", "cmd-card-api-1");
    expect(onAcpApi).not.toHaveBeenCalled();
    fxApi.harness.resume();
    await vi.waitFor(() => expect(fxApi.getApiCalls()).toBeGreaterThan(callsBefore), { timeout: 4_000 });
  });

  it("writes context-only entries in ACP mode for HubHostActions, TicketControlService, and TicketReconciler", async () => {
    const fx = await createHubTestCtx({ mockEnvs: false, mainBrain: true });
    const { hub, localEnvRoot, liveSettings, runtimeGates, turnContext, workerTicketTask } = fx;
    const conv = hub.rootConversation;
    const convId = Number(conv.id);
    const ticketId = "T-0001";
    const workerConv = await hub.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
    await hub.harness.commit(async (tx) => {
      const state = (await tx.doc(KuloStateDoc)) as KuloDurableState;
      ensureDefaultRootTopic(state);
      state.tickets[ticketId] = {
        id: ticketId, commandId: "cmd-b6-1", title: "Deploy check", goal: "Check", scope: "deploy", role: "coder",
        status: "running", envId: hub.envManager.localEnvId, executionDomain: "computer", workspaceDir: localEnvRoot,
        readOnly: false, workerConversationId: Number(workerConv.id), runEpoch: 1, createdAt: Date.now(),
        updatedAt: Date.now(), accumulatedRunningMs: 0, originTopicId: "root", originConversationId: convId,
      } as never;
      state.conversationToTicket[String(workerConv.id)] = ticketId;
    }, ctx);

    const hostActions = new HubHostActions({
      harness: hub.harness, envManager: hub.envManager, projects: hub.projects,
      actionConfirmations: hub.actionConfirmations, connectionManager: hub.connectionManager,
      inlineWaiters: new InlineDispatchWaiters(), runtimeGates, turnContext, steerTicket: asyncNoop,
    });
    const pendingReq = await hub.actionConfirmations.createPendingOrchestratorRequest({
      conversationId: convId, kind: "host_action", fingerprint: "fp-b6-1",
      payload: { kind: "host_action", envId: hub.envManager.localEnvId, envName: "MacMini", summary: "Restart nginx", commands: ["echo ok"], ticketId, runEpoch: 1, requestId: "call-b6-1", executionMode: "trusted" },
    }, ctx);
    await hub.harness.commit(async (tx) => {
      const t = (await tx.doc(KuloStateDoc)).tickets[ticketId]!;
      t.status = "waiting";
      t.waiting = { reason: "coordinator", since: Date.now(), detail: "Restart nginx", waitToken: `host-action-req:${pendingReq.id}`, requestId: pendingReq.id };
    }, ctx);
    await hostActions.relayRequest(ticketId);

    vi.spyOn(hub.envManager, "requestHostAction").mockResolvedValue({ ok: true, exitCode: 0, stdout: "done", stderr: "" } as never);
    const directReq = await hub.actionConfirmations.createPendingOrchestratorRequest({
      conversationId: convId, kind: "host_action", fingerprint: "fp-b6-direct",
      payload: { kind: "host_action", envId: hub.envManager.localEnvId, envName: "MacMini", summary: "Check uptime", commands: ["uptime"], executionMode: "trusted" },
    }, ctx);
    const approvedDirect = await hub.actionConfirmations.resolveProgrammatically(
      directReq.id, { status: "approved", selectedChoiceId: "confirm", resultSummary: "ok", markExecuted: false }, ctx,
    );
    await hostActions.executeResolvedHostAction(approvedDirect!, convId);

    const control = fx.makeControl({ execDeps: () => hostActions.execDeps() });
    await control.steerTicket({ ticketId, commandId: "cmd-b6-manual-detail", text: "先检查配置文件再重启" }, ctx);

    const connReqSpy = vi.spyOn(hub.connectionManager, "getRequest")
      .mockResolvedValue({ id: "conn-req-b6", ticketId, connectionId: "conn-ssh-1", reason: "Need SSH", status: "pending" } as never);
    const reconciler = new TicketReconciler({
      harness: hub.harness, envManager: hub.envManager, projects: hub.projects,
      connectionManager: hub.connectionManager, usageCaps: hub.usageCaps, liveSettings, runtimeGates,
      ports: {
        watchdog: { untrack: noop }, computer: { buildTicketSessionCleanupTasks: () => [] },
        hostActions: { relayRequest: asyncNoop }, connectionsBridge: { resumeConnectionDecision: asyncNoop },
        stagedApply: { discardTicketStagedWorkspace: async () => false },
        mediaJobs: () => ({ list: async () => [], stop: asyncNoop }) as never, workerTicketTask,
        notifyInlineWaiters: noop, ensureTopicWatchedByConversation: asyncNoop,
        broadcastProjects: asyncNoop, steerTicket: async () => ({} as never),
      },
    });

    await hub.harness.commit(async (tx) => {
      const t = (await tx.doc(KuloStateDoc)).tickets[ticketId]!;
      t.status = "waiting";
      t.waiting = { reason: "connection", since: Date.now(), waitToken: "conn-req-b6" };
    }, ctx);
    await reconciler.relayConnectionRequest(ticketId);
    expect(connReqSpy).toHaveBeenCalled();

    await hub.harness.commit(async (tx) => {
      const t = (await tx.doc(KuloStateDoc)).tickets[ticketId]!;
      t.status = "running";
      t.waiting = undefined;
      t.latestReport = { state: "blocked", summary: "Need staging credentials", question: "Use staging?", at: Date.now() };
    }, ctx);
    await reconciler.parkTicket(ticketId, { reason: "coordinator", since: Date.now(), detail: "Use staging?" });

    hub.harness.resume();
    await new Promise((r) => setTimeout(r, 80));
    expect(fx.getApiCalls()).toBe(0);
    const written = await readContextOnly(conv);
    expect(written.map((e) => e.data.eventKind)).toEqual(expect.arrayContaining(["host_action_request", "host_action_result", "user_task_instruction", "connection_request"]));
    expect(written.some((e) => e.data.ticketId === ticketId && (e.data as Record<string, unknown>).state === "blocked")).toBe(true);
    expect(extractDisplayMessages((await conv.entries({ order: "ascending" }, 100, undefined, ctx)).items, conv.id)).toHaveLength(0);
  });
});

describe("Run Health Turn Guard", () => {
  it("exports centralized turn budgets, caps subagent overrides, and injects wrap-up reminder only near maxTurns", async () => {
    expect([ORCHESTRATOR_MAX_TURNS, WORKER_MAX_TURNS, WRAP_UP_MARGIN_TURNS, SUBAGENT_MAX_TURNS, SETTINGS_ASSISTANT_MAX_TURNS])
      .toEqual([60, 120, 2, 25, 25]);
    expect([resolveRoleTurnBudget("orchestrator"), resolveRoleTurnBudget("worker"), resolveRoleTurnBudget("subagent")])
      .toEqual([{ maxTurns: 60, wrapUpTurn: 58 }, { maxTurns: 120, wrapUpTurn: 118 }, { maxTurns: 25, wrapUpTurn: 23 }]);
    expect([resolveRoleTurnBudget("subagent", 120).maxTurns, resolveRoleTurnBudget("subagent", 10).maxTurns]).toEqual([25, 10]);

    const dir = useTempDir("kulo-run-health-");
    const seen: string[] = [];
    const scripted = createScriptedModels({
      provider: "rh-min", modelId: "m1",
      fallback: [
        () => toolTurn("ping", {}, "c1"),
        (c) => {
          seen.push(JSON.stringify(c.messages));
          return toolTurn("ping", {}, "c2");
        },
        (c) => {
          seen.push(JSON.stringify(c.messages));
          return textTurn("done");
        },
      ],
    });
    const storage = await openNodeSqliteStorage(path.join(dir, "test.sqlite"));
    registerCleanup(() => storage.close(ctx));
    const runHealth = createRunHealthController({ resolveRole: () => "orchestrator" });
    registerCleanup(() => runHealth.close());
    const pingExt = defineExtension({
      name: "test-ping",
      tools: [defineTool({
        name: "ping", description: "ping", parameters: obj({}),
        execute: async () => ({ output: [{ type: "text", text: "pong" }] }),
      })],
    });
    const registry = createRegistry();
    registry.install(runHealth.extension);
    registry.install(pingExt);
    const harness = await Harness.open(storage, { models: scripted.models, registry }, ctx);
    registerCleanup(() => harness.close(ctx));
    const conv = await harness.root(ctx, {
      agent: { model: { provider: "rh-min", modelId: "m1" }, extensions: [runHealth.extension, pingExt], maxTurns: 4 },
    });
    await (await conv.submit({ type: "input", content: "go" }, ctx)).wait(ctx);
    expect([seen.length, seen[0]!.includes("[KULO_RUN_HEALTH]"), seen[1]!.includes("[KULO_RUN_HEALTH]"), seen[1]!.includes("2/4")])
      .toEqual([2, false, true, true]);
  });
});
