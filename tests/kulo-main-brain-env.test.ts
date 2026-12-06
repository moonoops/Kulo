import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MainBrainMcpInvocation } from "@kulo/env";
import type { ExternalClientConnection, TicketCardView } from "@kulo/protocol";
import { connectAcp, type ExternalDriverContext } from "../packages/env/src/external-agent-drivers.js";
import {
  ExternalAgentService, isExternalAgentRequest, isExternalAgentResponse,
} from "../packages/env/src/external-agents.js";
import { isValidExternalToolRequestMessage } from "../packages/env/src/external-agent-validation.js";
import {
  assertIsolatedMainBrainCommands, ensureMainBrainIsolationDirs, isAllowedMainBrainPermission,
  launchMainBrainAcpTurn, MAIN_BRAIN_ISOLATION_ERROR_CODE as ISO_ERR, selectMainBrainPermissionChoice,
} from "../packages/env/src/main-brain-acp-host.js";
import { startMainBrainMcp, validateMainBrainToolArguments } from "../packages/env/src/main-brain-mcp.js";
import { ProjectDirectoryRegistry } from "../packages/env/src/project-directories.js";
import { KuloSettingsDoc, resolveHubConfig, SettingsUpdateError } from "@kulo/hub";
import {
  applySettingsBlockUpdate, hydrateSettingsFromConfig, parseMainBrainConfig,
  rollbackSettingsToSnapshot, toPublicSettingsView, validateMainBrainConfig,
} from "../packages/hub/src/settings.js";
import {
  createMainBrainMcpDispatcher, MAIN_BRAIN_MCP_RESULT_MAX_BYTES, MainBrainMcpDispatchError,
  type MainBrainAuthorizedTurn, type MainBrainMcpDispatchDeps,
} from "../packages/hub/src/main-brain-mcp-dispatch.js";
import type { StopTicketOrigin } from "../packages/hub/src/ticket-control-service.js";
import {
  isModelDispatch, isTrustedManualDispatch, type DispatchTicketInput,
} from "../packages/hub/src/ticket-dispatch-service.js";
import {
  buildAntigravityMainBrainGroup, buildMainModelChangePatch, buildMainProviderChangePatch,
  buildMainThinkingChangePatch, MAIN_BRAIN_ANTIGRAVITY_LABEL, MAIN_BRAIN_ANTIGRAVITY_PROVIDER_ID,
  pickDefaultMainBrainModel, resolveActiveMainModelSelection, withMainBrainProviderGroup,
} from "../packages/web/src/features/settings/main-brain-provider-options.js";
import {
  buildProviderModelGroups, selectedDefaultProvider,
} from "../packages/web/src/features/settings/settings-helpers.js";
import { callMcpJsonRpc, createFakeAcpPipe, type FakeAcpHarness } from "./helpers/acp-harness.js";
import { registerCleanup, useTempDir, waitFor } from "./helpers/temp-env.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const noop = () => {};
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
const rejCode = (p: Promise<unknown>, code: string) => expect(p).rejects.toMatchObject({ code });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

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
