import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {AssistantEntry, createRegistry, defineExtension, defineTool, Harness,
  MemoryStorage, type Conversation, type ConversationId, type EntryId, type EntryRecord, type JsonObject,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj } from "@earendil-works/pi-schema";
import { EnvManager, type MainBrainToolHandler } from "@kulo/env";
import type { KuloHub } from "@kulo/hub";
import {defaultRolePresets, describeKuloError, directExternalClientRoleId, MAIN_BRAIN_MCP_TOOL_NAMES, MAIN_BRAIN_TOOL_SURFACE_VERSION, mcpTextBudget, parseMainCheckinCronExpr,
  type EnvNodeDescriptor,
  type ExternalAgentRequest, type ExternalAgentResponse, type ExternalAgentRun, type ExternalClientConnection,
  type LiveStreamState, type ProjectView, type RolePreset, type TicketCardView,} from "@kulo/protocol";
import { connectAcp,
  type ExternalDriverContext } from "../packages/env/src/external-agent-drivers.js";
import { ExternalAgentService, isExternalAgentRequest,
  isExternalAgentResponse } from "../packages/env/src/external-agents.js";
import { isValidExternalToolRequestMessage} from "../packages/env/src/external-agent-validation.js";
import {assertIsolatedMainBrainCommands, ensureMainBrainIsolationDirs,
  isAllowedMainBrainPermission, launchMainBrainAcpTurn, MAIN_BRAIN_ISOLATION_ERROR_CODE as ISO_ERR,
    selectMainBrainPermissionChoice, } from "../packages/env/src/main-brain-acp-host.js";
import { startMainBrainMcp, validateMainBrainToolArguments,
  type MainBrainMcpInvocation } from "../packages/env/src/loopback-mcp-server.js";
import { ProjectDirectoryRegistry } from "../packages/env/src/project-directories.js";
import { AssistantProactiveWakeService} from "../packages/hub/src/assistant-proactive.js";
import { AssistantDoc,
  ensureAssistantState } from "../packages/hub/src/assistant-state.js";
import { resolveHubConfig,
  type KuloHubConfigOverrides } from "../packages/hub/src/config.js";
import { extractDisplayMessages } from "../packages/hub/src/hub.js";
import {KuloSettingsDoc, SettingsUpdateError, applySettingsBlockUpdate,
  hydrateSettingsFromConfig, parseMainBrainConfig, rollbackSettingsToSnapshot, toPublicSettingsView,
    validateMainBrainConfig, } from "../packages/hub/src/settings.js";
import {CoordinatorEventEntry, KuloStateDoc, WorkerRecoveryEntry, WorkerRelayEntry,
  ensureDefaultRootTopic, type KuloDurableState,} from "../packages/hub/src/state.js";
import { memberExecutionProfile, workspaceSelection } from "../packages/hub/src/workspace-executor.js";
import { createRunHealthController } from "../packages/hub/src/run-health-extension.js";
import * as RhPol from "../packages/hub/src/run-health-policy.js";
import { submitAutomaticChatInput } from "../packages/hub/src/chat-control.js";
import { HubDeliveryCoordinator} from "../packages/hub/src/hub-delivery-coordinator.js";
import { HubHostActions } from "../packages/hub/src/hub-host-actions.js";
import { InlineDispatchWaiters, LiveSettingsStore, TurnContextReader,
  type HubRuntimeGates } from "../packages/hub/src/hub-kernel-ports.js";
import { MainBrainAcpRunner,
  MainBrainStateDoc } from "../packages/hub/src/main-brain-acp-runner.js";
import { fixedMainBrainFallbackMessage,
  generateMainBrainFallback } from "../packages/hub/src/main-brain-delta-sync.js";
import { buildContextOnlyWriteEntry,
  shouldSubmitAsContextOnlyWrite } from "../packages/hub/src/main-brain-wake-gate.js";
import { MainCheckinScheduler, computeNextMainCheckinRunAt } from "../packages/hub/src/main-checkin-scheduler.js";
import { detectSenderLocalSignals } from "../packages/hub/src/env-routing-policy.js";
import { buildMainBrainSystemPromptAppend,
  formatMainBrainUserPrompt } from "../packages/hub/src/prompts/main-brain-acp.js";
import { createWorkerTicketTask } from "../packages/hub/src/scheduler.js";
import { workerRelayKey, workerRelayOwnerKey } from "../packages/hub/src/scheduler-relay.js";
import {createMainBrainMcpDispatcher, MAIN_BRAIN_MCP_RESULT_MAX_BYTES,
  MainBrainMcpDispatchError, type MainBrainAuthorizedTurn,
    type MainBrainMcpDispatchDeps,} from "../packages/hub/src/main-brain-wiring.js";
import { TicketControlService,
  type TicketControlPorts } from "../packages/hub/src/ticket-control-service.js";
import { resolveDispatchAgentAndEnv,
  resolveDispatchDomain } from "../packages/hub/src/ticket-dispatch.js";
import * as DispSvc from "../packages/hub/src/ticket-dispatch-service.js";
import { TicketReconciler } from "../packages/hub/src/ticket-reconciler.js";
import { KuloUiCards, KuloUserEntry } from "../packages/hub/src/ui-cards.js";
import * as MbOpts from "../packages/web/src/features/settings/main-brain-provider-options.js";
import { buildProviderModelGroups, selectedDefaultProvider
    } from "../packages/web/src/features/settings/settings-helpers.js";
import { callMcpJsonRpc, createFakeAcpPipe, type FakeAcpHarness, type FakeRpcHandler,
  type FakeAcpTurnContext } from "./helpers/acp-harness.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { saveFixtureMember } from "./helpers/fixture-member.js";
import { EXTERNAL_AGENT_CODEX_CHAT_CAPABILITY, EXTERNAL_AGENT_EXACT_MODEL_CAPABILITY } from "@kulo/protocol";
import { createHubFixture, createScriptedModels, textTurn,
  toolTurn } from "./helpers/hub-harness.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { createDeferred as def, registerCleanup as regC, stubEnv, TINY_PNG as PNG,
  useTempDir as td, waitFor as wf } from "./helpers/temp-env.js";

const noop = () => {};
const anoop = async () => {};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const AG = "acp:antigravity" as const;
const [NEON, CARB, OPUS, FAST] = ["gemini-4-neon", "gemini-4-carbon", "claude-opus-5-5", "fast-no-think"];
const [EFF3, EFF4] = [["low", "medium", "high"], ["low", "medium", "high", "xhigh"]];
const AG_ERR = "请先在「模型 & 订阅 → 第三方 Agent 客户端」连接 Antigravity。";
const WAV_0 = Buffer.from("UklGRiQAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQAAAAA=", "base64");
const TS_RE = /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2} \((?:Sun|Mon|Tue|Wed|Thu|Fri|Sat), [+-]\d{2}:\d{2}\) \| /m;
const IPH = { deviceId: "device-iphone", name: "iPhone", kind: "ios" as const };
const MBP = { deviceId: "device-mbp", name: "Macbook", kind: "computer" as const };
const mb = (modelId = NEON, thinkingLevel = "medium",
  provider: string = AG) => ({ provider, modelId, thinkingLevel });

const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const is = (a: unknown, b: unknown) => expect(a).toBe(b);
const mo = (a: unknown, b: object) => expect(a).toMatchObject(b);
const thr = (f: () => unknown, e?: any) => expect(f).toThrow(e);
const rej = (p: Promise<unknown>, e: any) => expect(p).rejects.toThrow(e);
const rejC = (p: Promise<unknown>, code: string,
  status?: number) => expect(p).rejects.toMatchObject(status ? { code,
    status } : { code });
const hasAll = (t: string, xs: readonly string[]) => xs.forEach((s) => expect(t).toContain(s));
const noSub = (t: string | undefined,
  xs: readonly string[]) => xs.forEach((s) => expect(t).not.toContain(s));
const reg = <T extends { close: () => unknown }>(x: T): T => (regC(() => x.close()), x);
const regH = (h: Harness) => (regC(() => h.close(ctx)), h);
const send = (hub: KuloHub, t: string,
  o: Parameters<KuloHub["sendUserMessage"]>[1] = {}) => hub.sendUserMessage(t, o, ctx);
const snapSt = (hub: KuloHub) => hub.harness.snapshot(KuloStateDoc, ctx);
const viewOf = (hub: KuloHub, tid = "root") => hub.getTopicView(tid, ctx);
const editDoc = <D extends Parameters<Harness["snapshot"]>[0]>(hub: KuloHub, Doc: D,
  fn: (d: any) => void) =>
  hub.harness.commit(async (tx) => fn(await tx.doc(Doc)), ctx);
const asc = async (conv: Conversation,
  lim = 100) => (await conv.entries({ order: "ascending" }, lim, undefined,
    ctx)).items;
const done = (t: FakeAcpTurnContext, txt?: string) => (txt && t.emitText(txt), t.finish("end_turn"));

beforeEach(() => {
  const ex = fs.existsSync;
  vi.spyOn(fs,
    "existsSync").mockImplementation((f) => (path.basename(String(f)) === ".env" ? false : ex(f)));
  stubEnv({ KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "",
    OPENAI_API_KEY: "", KULO_ENV_TOKENS: "" });});
afterEach(() => vi.restoreAllMocks());

const runReq = (taskId: string, requestId: string, conversationId: number, turnToken: string,
    prompt: string, cwd: string,
  ex: { runEpoch?: number; sessionId?: string; systemPromptAppend?: string } = {},) => ({
  operation: "run" as const, binding: { kind: "antigravity" as const, envId: "local",
    executable: process.execPath }, taskId, runEpoch: ex.runEpoch ?? 1, requestId, prompt,
      cwd, readOnly: true, allowSubagents: false, timeoutMs: 10_000,
      ...(ex.sessionId ? { sessionId: ex.sessionId } : {}),
  mainBrain: { mode: "main_brain" as const, conversationId, turnToken,
    agentName: "kulo-main",
    ...(ex.systemPromptAppend ? { systemPromptAppend: ex.systemPromptAppend } : {}) },});

const mkReg = (dir: string) => new ProjectDirectoryRegistry({
  deviceId: "local", filePath: path.join(dir, ".kulo-env/grants.json"),
    scratchRoot: path.join(dir, "scratch"), });
const mkSvc = (rootDir: string, acp: FakeAcpHarness,
    mainBrainToolHandler: MainBrainToolHandler = async () => ({ ok: true }),
    toolHandler?: (inv: any) => Promise<unknown>,) => reg(new ExternalAgentService({ envId: "local",
      rootDir,
  projectRegistry: mkReg(rootDir), ...(toolHandler ? { toolHandler } : {}),
    mainBrainToolHandler, pipeFactory: acp.pipeFactory }));
const launchMb = (o: { stateDir: string; homeDir?: string;
  availableCommandsTimeoutMs?: number; request: ReturnType<typeof runReq>;
  acp: FakeAcpHarness; complete?: ReturnType<typeof vi.fn> }) =>
  launchMainBrainAcpTurn({ ...o, executable: process.execPath, pipe: o.acp.pipeFactory,
    toolHandler: async () => ({ ok: true }), event: noop, session: noop, submitted: noop,
    complete: o.complete ?? vi.fn() });
const waitRun = (svc: ExternalAgentService, runId: string) => wf(async () => {
  const r = await svc.request({ operation: "inspect", runId });
  return r.type === "run" && r.run.state === "completed" ? r : undefined;}, 4_000);
const turnMcp = (t: FakeAcpTurnContext, id: number, name: string, args: Record<string, unknown>) =>
  callMcpJsonRpc(t.mcpUrl!, t.mcpAuth!,
    { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
const mcpTxt = (res?: Record<string, unknown>) => (
    (res?.result as { content?: Array<{ text: string }> } | undefined)?.content?.[0]?.text) ??
      "";

describe("ACP Main Brain Env host, isolation gate, permissions, MCP", () => {
  it("corrects invalid read parameters in one Antigravity turn and persists only one diagnostic per hint", async () => {
    const pending = def<FakeAcpTurnContext>();
    const acp = createFakeAcpPipe({ onTurn: turn => pending.resolve(turn) });
    const calls: MainBrainMcpInvocation[] = [];
    const svc = mkSvc(td("kulo-input-correction-"), acp, async inv => {
      calls.push(inv);
      return { ok: true };
    });
    const req = runReq("main-brain-conv-7", "input-corrections", 7, "turn-7", "Check the results", "/");
    await svc.request(req);
    const turn = await pending.promise;
    let id = 0;
    const invoke = async (name: string, args: Record<string, unknown>) => {
      const toolCallId = `read-${++id}`;
      acp.emit({
        jsonrpc: "2.0", id: toolCallId, method: "session/request_permission",
        params: {
          sessionId: turn.sessionId,
          toolCall: { toolCallId, kind: "execute", name: "call_mcp_tool", title: `MCP Tool ${name}`,
            rawInput: { ServerName: "kulo-brain", ToolName: name, Arguments: args } },
          options: [{ optionId: "once", kind: "allow_once", name: "Allow once" },
            { optionId: "deny", kind: "reject_once", name: "Deny" }],
        },
      });
      const permission = await wf(() => acp.sent.find(m => m.id === toolCallId));
      expect(permission.result).toMatchObject({ outcome: { outcome: "selected", optionId: "once" } });
      return (await turnMcp(turn, id, name, args)).body.result;
    };
    const mistakes = [
      ["kulo_tasks", { action: "list" }, "list_instead_of_status", /action.*status/],
      ["kulo_memory", { action: "history_recent", scope: "conversation", limit: 8 }, "history_recent_scope", /history_recent.*limit.*scope/],
      ["kulo_tool_output_read", { file_path: "/private/sample-not-for-logs/output.txt" }, "file_path_instead_of_id", /archive_id.*tool_call_id/],
      ["kulo_memory", { action: "history_search", query: "sample-not-for-logs", offset: 3 }, "history_search_offset", /cursor/],
      ["kulo_life", { action: "status" }, "ambiguous_status", /health_status.*Home Assistant is unavailable/],
      ["kulo_skill", { name: "interactive-html" }, "invalid_input", /"action":"read","id":/],
      ["kulo_tool_output_read", { path: "sample-not-for-logs" }, "file_path_instead_of_id", /archive_id.*tool_call_id/],
      ["kulo_tasks", { action: "apply", file_path: "sample-not-for-logs", task_id: "test" }, "invalid_input", /paths/],
      ["kulo_dispatch", { task: "sample-not-for-logs", target_device: "laptop", scope: "summary" }, "task_instead_of_goal", /No task was dispatched.*goal/],
      ["kulo_dispatch", { acceptance: "sample-not-for-logs" }, "own_handoff", /No task was dispatched.*original request.*context_summary/],
      ["kulo_dispatch", { assignment: "sample-not-for-logs" }, "own_handoff", /No task was dispatched.*original request.*context_summary/],
    ] as const;
    for (const [name, args, code, message] of mistakes) {
      const reply = await invoke(name, args);
      expect(reply).toMatchObject({ isError: true, structuredContent: {
        code: "invalid_arguments", tool: name, side_effect: false, correction: code,
      }, content: [{ type: "text", text: expect.stringMatching(message) }] });
      expect(JSON.stringify(reply)).not.toContain("sample-not-for-logs");
    }
    expect(calls).toHaveLength(0);
    const corrected = [
      ["kulo_tasks", { action: "status" }],
      ["kulo_memory", { action: "history_recent", limit: 8 }],
      ["kulo_tool_output_read", { archive_id: "from-receipt" }],
      ["kulo_skill", { action: "read", id: "interactive-html" }],
    ] as const;
    for (const [name, args] of corrected) expect(await invoke(name, args)).not.toHaveProperty("isError", true);
    expect(calls.map(c => [c.name, c.args])).toEqual(corrected);
    done(turn, "Here are the results.");
    const { run } = await waitRun(svc, req.requestId);
    expect(run.text).toBe("Here are the results.");
    expect(acp.seenPrompts).toHaveLength(1);
    const events = run.events.filter(e => e.type === "state").map(e => e.text);
    expect(events.filter(t => t.startsWith("MCP input correction "))).toEqual(
      mistakes.map(([tool, , code]) => `MCP input correction tool=${tool} code=${code}`),
    );
    expect(events.join("\n")).not.toMatch(/Blocked main-brain permission|sample-not-for-logs/);
    const file = fs.readdirSync(svc.rootDir).find(f => /^[a-f\d]{64}\.json$/.test(f))!;
    const saved = await wf(() => {
      const receipt = JSON.parse(fs.readFileSync(path.join(svc.rootDir, file), "utf8"));
      return receipt.run.state === "completed" && receipt.run.events;
    });
    expect(saved).toEqual(run.events);
  });

  it("isolates member workspaces and refuses to resume another member's native transcript", async () => {
    const root = td("kulo-member-native-");
    const handlers: Record<string, () => { sessionId: string }> = {};
    const acp = createFakeAcpPipe({ handlers, onTurn: t => { t.emitText("ok"); t.finish(); } });
    const svc = mkSvc(root, acp);
    const request = (id: string, cid: number, memberId: string, sessionId?: string) => {
      const base = runReq(`main-brain-conv-${cid}`, id, cid, id, "hi", root, { sessionId });
      return { ...base, mainBrain: { ...base.mainBrain, memberId, agentName: "member",
        posture: "isolated_brain" as const, staticPrompt: `You are ${memberId}` } };
    };
    const start = async (req: ReturnType<typeof request>) => {
      await svc.request(req);
      const { run } = await waitRun(svc, req.requestId);
      await wf(async () => {
        const r = await svc.request({ operation: "inspect", runId: req.requestId });
        return r.type === "run" && r.run.quiescent ? true : undefined;
      });
      const handshake = acp.sent.findLast(m => m.method === "session/new" || m.method === "session/resume" || m.method === "session/load");
      const { cwd, args } = acp.pipes.find(p => p.options.cwd === handshake?.params?.cwd)!.options;
      return { sessionId: run.sessionId!, cwd, gemini: args[args.indexOf("--gemini-dir") + 1] };
    };
    const a = await start(request("a1", 11, "m1"));
    expect(a.sessionId).toBeTruthy();
    const md = fs.readFileSync(path.join(a.cwd, ".agents/agents/member/agent.md"), "utf8");
    expect(md).not.toMatch(/Kulo personal assistant|你是 .*Kulo|大总管|m1/i);
    expect(md).toContain("search_web");
    await expect(svc.request(request("bad-member", 11, "m2", a.sessionId))).rejects.toThrow(/does not belong/);
    await expect(svc.request(request("bad-topic", 12, "m1", a.sessionId))).rejects.toThrow(/does not belong/);
    await expect(svc.request(runReq("owner", "bad-owner", 1, "owner", "hi", root, { sessionId: a.sessionId })))
      .rejects.toThrow(/does not belong/);
    const b = await start(request("b1", 12, "m2"));
    expect(b.cwd).not.toBe(a.cwd);
    expect(b.gemini).not.toBe(a.gemini);
    expect(await start(request("a2", 11, "m1", a.sessionId))).toEqual(a);
    handlers["session/new"] = () => ({ sessionId: a.sessionId });
    for (const req of [request("clash", 13, "m3"), runReq("owner", "owner-clash", 1, "owner", "hi", root)]) {
      await svc.request(req);
      const clash = await wf(async () => {
        const r = await svc.request({ operation: "inspect", runId: req.requestId });
        return r.type === "run" && ["failed", "completed"].includes(r.run.state) ? r.run : undefined;
      });
      expect(clash.error).toContain("existing native session");
    }
    expect(acp.seenPrompts).toHaveLength(3);
  });

  it.each(["main", "worker"])("keeps the original %s binding when Antigravity resumes a different session", async (mode) => {
    const root = td("kulo-acp-resume-");
    const tool = mode === "main" ? "kulo_memory" : "kulo_task_context";
    const args = mode === "main" ? { action: "history_recent" } : {};
    const handler = vi.fn(async () => ({ ok: true }));
    let discovery: unknown, premature: unknown;
    const handlers: Record<string, FakeRpcHandler> = {
      "session/resume": async msg => {
        const [server] = msg.params!.mcpServers as Array<{ url: string; headers: Array<{ value: string }> }>;
        const rpc = (id: number, method: string, params: object) =>
          callMcpJsonRpc(server!.url, server!.headers[0]!.value, { jsonrpc: "2.0", id, method, params });
        discovery = (await rpc(1, "tools/list", {})).body.result;
        premature = (await rpc(2, "tools/call", { name: tool, arguments: args })).body.result;
        return { sessionId: "wrong-native-id" };
      },
    };
    const acp = createFakeAcpPipe({ handlers, onTurn: async turn => {
      await turnMcp(turn, 3, tool, args);
      turn.emitText("ok");
      turn.finish();
    } });
    const svc = mkSvc(root, acp, handler, handler);
    const start = async (epoch: number, sessionId?: string) => {
      const { mainBrain, ...req } = runReq(mode, `turn-${epoch}`, 1, `token-${epoch}`, "hello", path.join(root, "work"), { runEpoch: epoch, sessionId });
      await svc.request(mode === "main" ? { ...req, mainBrain: { ...mainBrain, warmSession: true } } : { ...req, taskTools: true });
      return wf(async () => {
        const r = await svc.request({ operation: "inspect", runId: req.requestId });
        return r.type === "run" && r.run.quiescent ? r.run : undefined;
      });
    };
    const first = await start(1);
    expect(first.state).toBe("completed");
    expect(first.sessionId).toBeTruthy();
    expect(handler).toHaveBeenCalledTimes(1);
    handler.mockClear();
    const second = await start(2, first.sessionId);
    expect(second).toMatchObject({ state: "failed", sessionId: first.sessionId, error: expect.stringMatching(/native session ID/i) });
    expect(JSON.stringify(second)).not.toContain("wrong-native-id");
    expect(acp.seenPrompts).toHaveLength(1);
    expect(discovery).toMatchObject({ tools: expect.arrayContaining([expect.objectContaining({ name: tool })]) });
    expect(premature).toMatchObject({ isError: true });
    expect(handler).not.toHaveBeenCalled();
    delete handlers["session/resume"];
    expect(await start(3, first.sessionId)).toMatchObject({ state: "completed", sessionId: first.sessionId });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("counts per-call ACP reports only for the selected session and model, never context occupancy", async () => {
    const acp = createFakeAcpPipe({
      onTurn: turn => {
        turn.emitUpdate({ sessionUpdate: "usage_update", used: 5000, size: 10000, cumulativeUsage: { totalTokens: 120000 } });
        acp.emitUpdate({ sessionUpdate: "token_usage", usage: { totalTokens: 99999 } }, "another-session");
        turn.emitUpdate({ sessionUpdate: "token_usage", model: CARB, usage: { totalTokens: 1000 } });
        turn.emitUpdate({ sessionUpdate: "token_usage", usage: { inputTokens: -5, outputTokens: 10, totalTokens: 5 } });
        turn.emitUpdate({ sessionUpdate: "token_usage", model: NEON, usage: {
          totalTokens: 110, inputTokens: 100, outputTokens: 10, cachedReadTokens: 20, cachedWriteTokens: 15, thoughtTokens: 5,
        } });
        turn.emitUpdate({ sessionUpdate: "token_usage", usage: { totalTokens: 80 } });
        done(turn, "OK");
      },
    });
    const svc = mkSvc(td("kulo-usage-"), acp);
    await svc.request({ ...runReq("mb-1", "usage-run", 1, "turn-1", "hello", "/"), modelId: NEON });
    const { run } = await waitRun(svc, "usage-run");
    expect(run.contextUsage?.usedTokens).toBe(5000);
    expect(run.tokenUsage).toEqual({ input: 65, output: 10, cacheRead: 20, cacheWrite: 15, totalTokens: 190 });
  });

  it("enforces noLocalClient, systemPrompt.append & permissions", async () => {
    const cwd = td("kulo-mb-drv-");
    for (const sessionId of [undefined, "sess-existing-1"]) {
      const evs: Array<{ type: string; text: string }> = [];
      const [complete, onCmds] = [vi.fn(), vi.fn()];
      const acp = createFakeAcpPipe({sessionIdPrefix: "sess-new",
          availableCommands: [{ name: "plan" }, { name: "grill-me" }, { name: "learn" }],
            onTurn: (turn) => {
          [["fs-1", "fs/read_text_file", { path: "/etc/passwd" }],
            ["term-1", "terminal/create",
              { command: "id" }]].forEach(([id, method, x]) => acp.emit({ jsonrpc: "2.0",
                id, method,
              params: { sessionId: turn.sessionId, ...(x as object) } }));
          turn.emitThought("pondering...");
          turn.emitText("OK");
          setTimeout(() => turn.finish("end_turn"), 25);},});
      const { driver } = await connectAcp({binding: { kind: "antigravity",
        envId: "local" }, executable: process.execPath, cwd, readOnly: true, noLocalClient: true,
        extraArgs: ["--agent", "kulo-main", "--include-default-customizations=false",
          "--gemini-dir", path.join(cwd, "iso")],
        systemPromptMetaAppend: "DYNAMIC_CONTEXT_BLOCK", sessionId, prompt: "hello",
          timeoutMs: 10_000, servers: [],
        pipe: acp.pipeFactory, event: (type, text) => evs.push({ type, text }),
          session: noop, submitted: noop, complete, permission: async () => "",
            onAvailableCommands: onCmds,});
      regC(() => driver.close());
      await wf(() => (complete.mock.calls.length > 0 ? true : undefined), 4_000);
      eq([acp.latestPipe!.options.args,
          acp.sent.find((m) => m.method === "initialize")?.params?.clientCapabilities,
        acp.sent.find((m) => m.method === (sessionId ? "session/resume" : "session/new"))?.params?._meta,
        acp.sent.find((m) => m.id === "fs-1")?.error?.code,
          acp.sent.find((m) => m.id === "term-1")?.error?.code, evs,], [
        expect.arrayContaining(["--agent", "kulo-main",
          "--include-default-customizations=false", "--gemini-dir"]),
        { fs: { readTextFile: false, writeTextFile: false }, terminal: false, session: { tokenUsage: {} } },
          { antigravity: { systemPrompt: { append: "DYNAMIC_CONTEXT_BLOCK" } } }, -32601,
            -32601,
          expect.arrayContaining([{ type: "thought", text: "pondering..." },
            { type: "message", text: "OK" }]),
      ]);
      expect(onCmds).toHaveBeenCalledWith(["plan", "grill-me", "learn"]);
      expect(complete).toHaveBeenCalledWith("completed");}

    const [memT, oneP] = ["mcp_kulo-brain_kulo_memory", "mcp_1password_environments_list_secrets"];
    const choices = [{ id: "allow_once", label: "Allow" },
      { id: "reject_once", label: "Reject" }];
    const pCases: Array<[string, string | undefined, boolean]> = [
      [`Run ${memT}`, memT, true], ['"Node.js LTS" on Web', "search_web", true],
        [`Run ${memT}`, "run_command", false],
          ["Run mcp_kulo-brain_kulo_dispatch", undefined, true],
        ["read_file", "read_file", false], [oneP, undefined, false],
      ["mcp_kulo-brain_kulo_tasks", undefined, true], ["search_web", undefined, true],
        ["search_web", oneP, false], ["run_command", undefined, false],
          [`${memT}_extra`, undefined, false],
        [`Run ${memT}; rm -rf /`, undefined, false],];
    pCases.forEach(([t, n, ok]) => eq([isAllowedMainBrainPermission(t, n),
      selectMainBrainPermissionChoice(t, choices, n)], [ok, ok ? "allow_once" : "reject_once"]));

    const stateDir = td("kulo-mb-perm-");
    const complete = vi.fn();
    const acp = createFakeAcpPipe({sessionIdPrefix: "s-perm",
        availableCommands: [{ name: "schedule" }, { name: "plan" }, { name: "grill-me" },
          { name: "learn" }],
      onTurn: (turn) => {const options = choices.map((c) => ({ optionId: c.id, kind: c.id,
        name: c.label }));
        pCases.slice(0, 6).forEach(([title, name], i) => acp.emit({
          jsonrpc: "2.0", id: `p${i + 1}`, method: "session/request_permission",
          params: { sessionId: turn.sessionId,
            toolCall: { toolCallId: `p${i + 1}`, ...(name ? { name } : {}), title },
              options },}));
        setTimeout(() => turn.finish("end_turn"), 30);},});
    const launched = await launchMb({ stateDir, acp, complete,
      request: runReq("mc-1", "rp-1", 1, "tp-1", "perm", stateDir) });
    regC(async () => (launched.driver.close(), launched.mcp.close()));
    await wf(() => (complete.mock.calls.length > 0 ? true : undefined), 4_000);
    const outOf = (id: string) => (acp.sent.find((m) => m.id === id)?.result as
      { outcome?: { optionId?: string } } | undefined)?.outcome?.optionId;
    eq(pCases.slice(0, 6).map((_, i) => outOf(`p${i + 1}`)),
      pCases.slice(0, 6).map(([, , ok]) => (ok ? "allow_once" : "reject_once")));});

  it("fails closed on isolation violations & allows resume/builtins", async () => {
    const fakeHome = td("kulo-home-");
    const uGem = path.join(fakeHome, ".gemini");
    fs.mkdirSync(path.join(uGem, "config/skills/1password-environments"),
      { recursive: true });
    thr(() => ensureMainBrainIsolationDirs(uGem, "kulo-main", fakeHome), ISO_ERR);

    const dirty = td("kulo-dirty-");
    const dCfg = path.join(dirty, "main-brain-gemini/config");
    fs.mkdirSync(dCfg, { recursive: true });
    fs.writeFileSync(path.join(dCfg, "mcp_config.json"),
      JSON.stringify({ mcpServers: { "1password_environments": { command: "op" } } }));
    thr(() => ensureMainBrainIsolationDirs(dirty, "kulo-main", fakeHome), ISO_ERR);

    expect(() => assertIsolatedMainBrainCommands(["schedule", "plan", "grill-me", "learn"])).not.toThrow();
    const warned: string[] = [];
    expect(() => assertIsolatedMainBrainCommands(["plan", "future-builtin"],
      { onUnknownBuiltin: (u) => warned.push(...u) })).not.toThrow();
    eq(warned, ["future-builtin"]);
    for (const [cmds, opts] of [[["plan", "lark:im"], undefined], [["plan", "1password-environments"],
        { foreignNames: new Set(["1password-environments"]) }],
      [Array.from({ length: 25 }, (_, i) => `cmd-${i}`), undefined],
    ] as const) thr(() => assertIsolatedMainBrainCommands([...cmds], opts), ISO_ERR);

    for (const avail of [[{ name: "plan" }, { name: "1password-environments" }],
      false] as const) {
      const dir = td("kulo-iso-");
      const complete = vi.fn();
      const acp = createFakeAcpPipe({ availableCommands: avail as never });
      await rej(launchMb({stateDir: dir, homeDir: fakeHome,
        availableCommandsTimeoutMs: 120, acp,
        ...(avail ? { complete } : {}),
          request: runReq("mc-2", "r-iso", 2, "t-iso", "blocked", dir), }), ISO_ERR);
      is(acp.sent.some((m) => m.method === "session/prompt"), false);
      if (avail)
        expect(complete).toHaveBeenCalledWith("failed", expect.stringContaining(ISO_ERR));}

    const resDir = td("kulo-iso-res-");
    const resComp = vi.fn();
    const resumed = await launchMb({stateDir: resDir, homeDir: fakeHome,
      availableCommandsTimeoutMs: 120,
      acp: createFakeAcpPipe({ availableCommands: false }), complete: resComp,
      request: runReq("mc-3", "r-res", 3, "t-res", "resume", resDir,
        { runEpoch: 2, sessionId: "s-existing-1" }),});
    regC(async () => (resumed.driver.close(), resumed.mcp.close()));
    await wf(() => (resComp.mock.calls.length > 0 ? true : undefined), 4_000);
    expect(resComp).toHaveBeenCalledWith("completed");});

  it("validates MCP args/auth, service turns, and ACP steering", async () => {
    for (const [tool, args, ok] of [
      ["kulo_memory", { action: "recall", query: "火锅" }, true],
      ["kulo_memory", { action: "recall", after: "2023-04-01", before: "2023-04-30", limit: 20, scope: "project" }, true],
      ["kulo_memory", { action: "recall", query: "", after: "2023-04-01" }, true],
      ["kulo_memory", { action: "recall", query: "" }, false],
      ["kulo_memory", { action: "recall", query: "火锅", limit: 21 }, false],
      ["kulo_memory", { action: "history_search", after: "2023-04-01" }, false],
      ["kulo_memory", { action: "retain", content: "周三吃火锅", scope: "topic" }, true],
      ["kulo_memory", { action: "retain" }, false], ["kulo_dispatch",
        { goal: "fix bug", target_device: "macbook", read_only: true,
          attachments: ["att-1"] }, true],
      ["kulo_dispatch", { goal: "fix bug", unknownKey: 1 }, false],
      ["kulo_dispatch", { context_summary: "Review notes", context_entry_ids: [4] }, true],
      ["kulo_dispatch", { acceptance: "done" }, false],
      ["kulo_dispatch", { assignment: "worker" }, false],
      ["kulo_dispatch", { goal: "check", execute_at: "2026-12-07T14:00:00+08:00", repeat_every_seconds: 1800 }, true],
      ["kulo_dispatch", { goal: "check", repeat_every_seconds: 1800 }, false],
        ["kulo_tasks", { action: "status" }, true],
      ["kulo_tasks", { action: "stop", task_id: "t-1" }, true],
        ["kulo_tasks", { action: "stop" }, false],
      ["kulo_tasks", { action: "steer", task_id: "t-1", text: "go on" }, true],
      ["kulo_tasks", { action: "approve_permission", task_id: "t-1", permission_id: "p-1", run_epoch: 1, mode: "decide", choice_id: "allow" }, true],
      ["kulo_tasks", { action: "approve_permission", task_id: "t-1", permission_id: "p-1", run_epoch: 1, mode: "decide" }, false],
      ["kulo_tasks", { action: "approve_permission", task_id: "t-1", permission_id: "p-1", run_epoch: 1, mode: "ask_user" }, true],
      ["kulo_tasks", { action: "decide_host_action", request_id: "req-1", decision: "approve" }, true],
      ["kulo_tasks", { action: "apply_staged", task_id: "t-1" }, false],
      ["kulo_messages", { action: "digests", hours: 12 }, true],
      ["kulo_messages", { action: "lark_read", chat_id: "oc_1" }, true],
      ["kulo_messages", { action: "lark_read" }, false],
      ["kulo_messages", { action: "lark_propose_reply", chat_id: "oc_1", text: "hi" }, true],
      ["kulo_schedule", { action: "checkin_create", title: "巡检", instruction: "查消息", schedule_kind: "cron", cron_expr: "0,30 9-11 * * 1-5", timezone: "Asia/Shanghai" }, true],
      ["kulo_schedule", { action: "checkin_create", title: "巡检" }, false],
    ] as const) is(validateMainBrainToolArguments(tool, args), ok);

    const mcpCalls: MainBrainMcpInvocation[] = [];
    const mcp = reg(await startMainBrainMcp({ runId: "run-1", taskId: "mc-42",
      runEpoch: 3, cwd: "/tmp/mb", conversationId: 42, turnToken: "tok-42",
      handler: async (inv) => (mcpCalls.push(inv), { ok: true, echoed: inv.name }) }));
    const auth = mcp.server.headers[0]!.value;
    const unauth = await fetch(mcp.server.url,
      { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    const rpc = (id: number, method: string, params?: Record<string, unknown>) =>
      callMcpJsonRpc(mcp.server.url, auth,
        { jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
    eq([unauth.status, (((await rpc(2,
        "tools/list")).body.result as { tools: Array<{ name: string }> })?.tools ??
          []).map((t) => t.name),
      mcpTxt((await rpc(3, "tools/call", { name: "kulo_tasks",
        arguments: { action: "stop" } })).body).includes("No action taken"),
          (await rpc(4, "tools/call",
        { name: "kulo_dispatch",
          arguments: { goal: "check repo", target_device: "macbook" } })).status,
        mcpCalls,], [401, [...MAIN_BRAIN_MCP_TOOL_NAMES], true, 200,
      [{ scopeKind: "main", callId: expect.stringMatching(/^[0-9a-f]{64}$/), runId: "run-1", taskId: "mc-42", runEpoch: 3,
        cwd: "/tmp/mb", allowSubagents: false, conversationId: 42, turnToken: "tok-42", inlineTextBytes: mcpTextBudget(),
          name: "kulo_dispatch",
        args: { goal: "check repo", target_device: "macbook" } }],]);

    expect(validateMainBrainToolArguments("kulo_memory", {})).toBe(false);
    const empty = await rpc(11, "tools/call", { name: "kulo_memory", arguments: {} });
    expect(empty.body.result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("action") }] });
    expect(mcpCalls).toHaveLength(1);
    await rpc(5, "tools/call", {
      name: "kulo_memory", arguments: { action: "history_search", query: "notes", limit: 30, role: "user" },
    });
    expect(mcpCalls.at(-1)?.args).toEqual({ action: "history_search", query: "notes", limit: 20, role: "user" });
    for (const args of [{ action: "history_search", query: " " }, { action: "history_search", query: "trip", since: "2024-05-01" },
      { query: "trip" }, { query: "trip", sort: "chronological" },
      { query: "trip", after: "2025-01-01", before: "2025-06-01" },
      { action: "history_search", query: "trip", sort: "newest" },
      { action: "history_search", query: "trip", offset: 5 },
      { action: "history_search", query: "trip", query_text: "other", after: "2025-01-01", limit: 20 },
      { action: "history_search", query: "trip", sort: "chronological", sort_by: "date" },
      { action: "recall", query: "trip", date: "2024-05-01" }]) {
      const error = await rpc(6, "tools/call", { name: "kulo_memory", arguments: args });
      expect(error.body.result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("No search was run") }] });
    }
    for (const field of ["limit", "length", "maxChars"]) {
      const invalidRead = await rpc(7, "tools/call", {
        name: "kulo_memory", arguments: { action: "history_read", ref: "a".repeat(40), offset: 0, [field]: 272 },
      });
      expect(invalidRead.body.result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("max_chars") }] });
    }
    for (const field of ["id", "source_ref"]) {
      const reply = await rpc(8, "tools/call", { name: "kulo_memory", arguments: { action: "history_read", [field]: "b".repeat(40) } });
      expect(reply.body.result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("as ref") }] });
    }
    expect(mcpCalls).toHaveLength(2);
    const read = { action: "history_read", ref: "c".repeat(40), offset: 12 };
    const typo = { ...read, maxChars: 150 };
    expect(validateMainBrainToolArguments("kulo_memory", typo)).toBe(false);
    for (const extra of [{ maxChars: -1 }, { maxChars: 6001 }, { maxChars: null }, { offset: 1.5 }, { ref: "bad" },
      { limit: 10 }, { length: 10 }, { max_chars: 10 }, { query: "unknown" }, { extra: true }]) {
      const res = await rpc(9, "tools/call", { name: "kulo_memory", arguments: { ...typo, ...extra } });
      expect(res.body.result).toMatchObject({ isError: true, structuredContent: { code: "invalid_arguments", side_effect: false } });
    }
    expect(mcpCalls).toHaveLength(2);
    const corrected = { ...read, max_chars: 150 };
    await rpc(10, "tools/call", { name: "kulo_memory", arguments: corrected });
    expect(mcpCalls).toHaveLength(3);
    expect(mcpCalls.at(-1)).toMatchObject({ name: "kulo_memory", args: corrected });

    const req = runReq("mb-7", "r-e7", 7, "t-e7", "帮我记住暗号", "/",
      { systemPromptAppend: "ONLINE_DEVICES: macmini" });
    const baseT = { requestId: "a".repeat(32), scopeKind: "main" as const,
      runId: "r-e7", taskId: "mb-7", runEpoch: 1, cwd: "/tmp", allowSubagents: false,
      conversationId: 7, turnToken: "t-e7" };
    eq([isExternalAgentRequest(req),
      isValidExternalToolRequestMessage({ ...baseT, name: "kulo_memory",
        args: { action: "recall", query: "x" } }),
      isValidExternalToolRequestMessage({ ...baseT, name: "kulo_task_report", args: {} }),
      isValidExternalToolRequestMessage({ ...baseT, scopeKind: undefined as never,
        taskId: "t-1", name: "kulo_dispatch", args: {} }),], [true, true, false, false]);

    const mainCalls: Array<MainBrainMcpInvocation & { envId: string }> = [];
    const tktH = vi.fn(async () => ({ ticket: true }));
    const acp = createFakeAcpPipe({sessionIdPrefix: "sess-e2e",
        availableCommands: [{ name: "schedule" }, { name: "plan" }, { name: "grill-me" },
          { name: "learn" }],
      onTurn: async (turn) => {if (turn.mcpUrl && turn.mcpAuth)
        await turnMcp(turn, 99, "kulo_memory",
          { action: "retain", content: "暗号是蓝鲸" });
        turn.emitThought("先记住暗号");
        turn.emitText("记好啦");
        setTimeout(() => turn.finish("end_turn"), 30);},});
    const svc = mkSvc(td("kulo-env-svc-"), acp,
      async (inv) => (mainCalls.push(inv), { ok: true, saved: true }), tktH);
    const [r1, fin] = [await svc.request(req), await waitRun(svc, "r-e7")];
    eq([isExternalAgentResponse(r1), isExternalAgentResponse(fin),
      fin.run.events.some((ev) => ev.type === "thought" && ev.text === "先记住暗号")], [true, true, true]);
    mo(fin.run,
      { state: "completed", sessionId: "sess-e2e-1", text: "记好啦",
      streamingThinking: "先记住暗号" });
    await wf(() => (mainCalls.length > 0 ? true : undefined), 4_000);
    expect(tktH).not.toHaveBeenCalled();
    mo(mainCalls[0],
      { envId: "local", scopeKind: "main", conversationId: 7, turnToken: "t-e7",
      name: "kulo_memory", args: { action: "retain", content: "暗号是蓝鲸" } });

    is(isExternalAgentRequest({ operation: "steer", runId: "mb-s1",
      prompt: "插句话：1+1=?" }), true);
    for (const bad of [{ operation: "steer", runId: "mb-s1", prompt: "" },
      { operation: "steer", runId: "mb-s1", prompt: "bad\0text" },
      { operation: "steer", runId: "__proto__", prompt: "hi" },
      { operation: "steer", runId: "mb-s1", prompt: "hi",
        extra: 1 }]) {is(isExternalAgentRequest(bad), false);}

    const [waitNew, waitP1] = [def(), def()];
    const steerAcp = createFakeAcpPipe({sessionIdPrefix: "sess-steer",
      availableCommands: [{ name: "plan" }],
      handlers: {"session/new": async (_m, pipe) => {await waitNew.promise;
          pipe.emit({ jsonrpc: "2.0", method: "session/update",
            params: { sessionId: "sess-steer-1",
            update: { sessionUpdate: "available_commands_update",
              availableCommands: [{ name: "plan" }] } } });
          return { sessionId: "sess-steer-1", configOptions: [] };},}, onTurn: (turn) => {
        if (steerAcp.seenPrompts.length === 1) {
          steerAcp.emitText("第一部分回答。", "sess-steer-1");
          waitP1.resolve();} else
            if (steerAcp.seenPrompts.length === 3) {
          steerAcp.emitText("\n\n插话1和插话2一并答复。", "sess-steer-1");
          turn.finish("end_turn");}},});
    const steerSvc = mkSvc(td("kulo-steer-"), steerAcp);
    await steerSvc.request(runReq("mb-9", "mb-sr-1", 9, "ts-9", "第一句", "/"));
    const steerP = steerSvc.request({ operation: "steer", runId: "mb-sr-1",
      prompt: "插话1" });
    waitNew.resolve();
    await waitP1.promise;
    await steerP;
    await steerSvc.request({ operation: "steer", runId: "mb-sr-1", prompt: "插话2" });
    const steerDone = await waitRun(steerSvc, "mb-sr-1");
    eq(steerAcp.seenPrompts, ["第一句", "插话1", "插话2"]);
    mo(steerDone.run, { state: "completed", text: "第一部分回答。\n\n插话1和插话2一并答复。" });
    await rej(steerSvc.request({ operation: "steer", runId: "mb-sr-1", prompt: "太晚了" }),
      /no longer active/i);
  });});

const fakeTkt = (id = "T-0001", status: TicketCardView["status"] = "queued") => ({
  id, title: "Test task", role: "coder", roleLabel: "Coder", status, envId: "local",
  executionDomain: "computer", workspaceDir: "/tmp/work", createdAt: 1, updatedAt: 1,
    accumulatedRunningMs: 0, }) as unknown as TicketCardView;
const mkInv = (over: Partial<MainBrainMcpInvocation & { envId: string }> = {}) => ({
  scopeKind: "main" as const, envId: "local", runId: "run-1", taskId: "mb-5", runEpoch: 1,
  cwd: "/tmp/mb", allowSubagents: false, conversationId: 5, turnToken: "tok-valid",
  name: "kulo_tasks" as const, args: { action: "status" }, ...over,});

function mkDispH(over: Partial<MainBrainMcpDispatchDeps> = {}) {
  const active: MainBrainAuthorizedTurn = { conversationId: 5, topicId: "t-5",
    envId: "local", inputEntryIds: [41, 42], markPrivateHealth: vi.fn() };
  const dSpy = vi.fn<MainBrainMcpDispatchDeps["dispatchTicketForModel"]>(async () => ({ ticket: fakeTkt(
    "T-0042", "queued") }));
  const sSpy = vi.fn<MainBrainMcpDispatchDeps["stopTicket"]>(async (id) => fakeTkt(id, "stopped"));
  const lSpy = vi.fn<MainBrainMcpDispatchDeps["listTickets"]>(async () => ({ tickets: [fakeTkt(
    "T-0042", "running")] }));
  const rcSpy = vi.fn<MainBrainMcpDispatchDeps["memoryRecall"]>(async () => ({ items: [{ text: "Prefers dark mode" }] }));
  const rtSpy = vi.fn<MainBrainMcpDispatchDeps["memoryRetain"]>(async () => ({ ok: true }));
  const hSpy = vi.fn<MainBrainMcpDispatchDeps["historySearch"]>(async () => ({ hits: [{
    entryId: 12, text: "Earlier note" }] }));
  const deps: MainBrainMcpDispatchDeps = {authorizeToolCall: vi.fn(({ envId,
    conversationId, turnToken }) =>
      envId === active.envId && conversationId === active.conversationId &&
        turnToken === "tok-valid" ? active : undefined),
    dispatchTicketForModel: dSpy, stopTicket: sSpy, listTickets: lSpy,
      memoryRecall: rcSpy, memoryRetain: rtSpy, historySearch: hSpy,
    redact: (text) => text.replaceAll("TOP_SECRET_CONN_VALUE", "[已隐藏]"), ...over,};
  const handle = createMainBrainMcpDispatcher(deps);
  const call = (name: MainBrainMcpInvocation["name"],
    args: Record<string, unknown>) => handle(mkInv({ name, args }));
  return { deps, dSpy, sSpy, lSpy, rcSpy, rtSpy, hSpy, handle, call };}

describe("MainBrain MCP Dispatcher (main-brain-mcp-dispatch)", () => {
  it("enforces scope/turn auth, maps tools with originTurn, redacts & caps", async () => {
    const { handle, call, deps, dSpy, sSpy, lSpy, rcSpy, rtSpy, hSpy } = mkDispH();
    for (const bad of [mkInv({ turnToken: "expired" }), mkInv({ envId: "macbook" }),
      mkInv({ conversationId: 999 }), mkInv({ scopeKind: "ticket" as any })]) {
      await rejC(handle(bad), "main_brain_scope_invalid");}
    const authOf = (envId: string,
      inputEntryIds: number[]) => createMainBrainMcpDispatcher({...deps,
        authorizeToolCall: () => ({ conversationId: 5, topicId: "t-5", envId,
        inputEntryIds, markPrivateHealth: noop }),});
    await rejC(authOf("other-env", [41])(mkInv()), "main_brain_scope_invalid");
    await rejC(authOf("local", [])(mkInv()), "main_brain_scope_invalid");
    await rejC(handle(mkInv({ name: "kulo_apply_staged" as any })),
      "main_brain_tool_unknown");
    expect(lSpy).not.toHaveBeenCalled();

    const dRes = await call("kulo_dispatch",
      {goal: "Run tests\nNo regressions", target_device: "macbook",
        project_id: "proj-1", context_entry_ids: [12], read_only: true, scope: "packages/hub/src",
        context_summary: "Prior run passed", attachments: ["att_1", "att_2"],});
    const passed: DispSvc.DispatchTicketInput = dSpy.mock.calls[0]![0];
    eq([passed.originToolTaskId, passed.originConversationId,
      DispSvc.isTrustedManualDispatch(passed), DispSvc.isModelDispatch(passed)],
        [undefined, 5, false, true]);
    mo(passed,
      {originTurn: { conversationId: 5, inputEntryIds: [41, 42] }, title: "Run tests",
        envId: "macbook", projectId: "proj-1", contextEntryIds: [12], workspaceMode: "read_only",
        scope: "packages/hub/src", contextSummary: "Prior run passed", attachmentIds: ["att_1", "att_2"],});
    mo(dRes, { ticket: { id: "T-0042" } });
    expect(passed).not.toHaveProperty("memberId");
    await rejC(call("kulo_dispatch", { goal: "Sneak", member_id: "codex-main" }), "invalid_main_brain_tool_arguments");
    await rejC(call("kulo_dispatch", { goal: "Sneak", agent: "codex-main" }), "invalid_main_brain_tool_arguments");
    await rejC(call("kulo_dispatch", { goal: "Sneak", workspaceMode: "direct" }),
      "invalid_main_brain_tool_arguments");

    eq(await call("kulo_memory", { action: "recall", query: "theme", budget: "low" }),
      { items: [{ text: "Prefers dark mode" }] });
    expect(rcSpy).toHaveBeenCalledWith({ conversationId: 5, topicId: "t-5", query: "theme", budget: "low" });
    eq(await call("kulo_memory", { action: "recall", after: "2023-03-01", before: "2023-03-31", limit: 20, scope: "project" }),
      { items: [{ text: "Prefers dark mode" }] });
    expect(rcSpy).toHaveBeenLastCalledWith({
      conversationId: 5, topicId: "t-5", query: "", limit: 20, scope: "project",
      after: "2023-03-01", before: "2023-03-31",
      afterMs: Date.UTC(2023, 2, 1, 0, 0, 0, 0), beforeMs: Date.UTC(2023, 2, 31, 23, 59, 59, 999),
    });
    eq(await call("kulo_memory", { action: "history_search", query: "deploy" }),
      { hits: [{ entryId: 12, text: "Earlier note" }] });
    expect(hSpy).toHaveBeenCalledWith(5, "deploy");
    eq(await call("kulo_memory", { action: "history_search", query: "deploy", scope: "project", after: "2023-03-01", limit: 12 }),
      { hits: [{ entryId: 12, text: "Earlier note" }] });
    expect(hSpy).toHaveBeenLastCalledWith(5, "deploy", { scope: "project", afterMs: Date.UTC(2023, 2, 1, 0, 0, 0, 0), limit: 12 });
    eq(await call("kulo_memory", { action: "retain", content: "Concise summaries.", scope: "topic" }),
      { ok: true });
    expect(rtSpy).toHaveBeenCalledWith({ conversationId: 5, topicId: "t-5", content: "Concise summaries.", scope: "topic" });
    for (const secret of ["token TOP_SECRET_CONN_VALUE",
      "key sk-proj-abcdefghijklmnopqrstuvwxyz1234567890"]) {
      await rejC(call("kulo_memory", { action: "retain", content: secret }),
        "main_brain_memory_secret");}
    expect(rtSpy).toHaveBeenCalledTimes(1);

    mo(await call("kulo_tasks", { action: "status" }), { tickets: [{ id: "T-0042" }] });
    expect(lSpy).toHaveBeenCalledWith(5, undefined);
    expect(await call("kulo_tasks",
      { action: "status", task_id: "T-0042" })).toBeDefined();
    expect(lSpy).toHaveBeenCalledWith(5, "T-0042");
    await rejC(call("kulo_tasks", { action: "stop" }),
      "invalid_main_brain_tool_arguments");
    mo(await call("kulo_tasks", { action: "stop", task_id: "T-0042" }),
      { ticket: { id: "T-0042", status: "stopped" } });
    eq([sSpy.mock.calls[0]![0], sSpy.mock.calls[0]![3]], ["T-0042", { conversationId: 5,
      originTurn: { conversationId: 5, inputEntryIds: [41, 42] } }]);
    for (const action of ["apply_staged", "approve", "close", "delete"]) {
      await rejC(call("kulo_tasks", { action, task_id: "T-0042" }),
        "main_brain_task_action_denied");}
    const permSpy = vi.fn(async () => ({ status: "ok" }));
    const hostSpy = vi.fn(async () => ({ status: "executed" }));
    const steerSpy = vi.fn(async () => fakeTkt("T-0042", "running"));
    const inspSpy = vi.fn(async () => ({ ticketId: "T-0042", status: "running" }));
    const extDisp = mkDispH({
      handleExternalAgentPermission: permSpy, decideHostAction: hostSpy, steerTicket: steerSpy, inspectWorker: inspSpy,
    });
    mo(await extDisp.call("kulo_tasks", { action: "approve_permission", task_id: "T-0042", permission_id: "p-1", run_epoch: 1, mode: "decide", choice_id: "allow" }), { status: "ok" });
    expect(permSpy).toHaveBeenCalledWith(
      { ticketId: "T-0042", permissionId: "p-1", runEpoch: 1, mode: "decide", choiceId: "allow" },
      expect.objectContaining({ conversationId: 5 }), expect.anything(),
    );
    mo(await extDisp.call("kulo_tasks", { action: "decide_host_action", request_id: "ha-1", decision: "ask_user", reason: "confirm" }), { status: "executed" });
    expect(hostSpy).toHaveBeenCalledWith(
      { requestId: "ha-1", decision: "ask_user", reason: "confirm" },
      expect.objectContaining({ conversationId: 5 }), expect.anything(),
    );
    mo(await extDisp.call("kulo_tasks", { action: "steer", task_id: "T-0042", text: "continue", interrupt: true }), { ticket: { id: "T-0042" } });
    expect(steerSpy).toHaveBeenCalled();
    mo(await extDisp.call("kulo_tasks", { action: "inspect", task_id: "T-0042" }), { ticketId: "T-0042" });
    expect(inspSpy).toHaveBeenCalledWith(5, "T-0042", expect.anything());
    await extDisp.call("kulo_dispatch", { goal: "Scheduled check", execute_at: "2026-12-07T14:00:00+08:00", repeat_every_seconds: 1800 });
    mo(extDisp.dSpy.mock.calls.at(-1)?.[0], { executeAt: "2026-12-07T14:00:00+08:00", repeatEverySeconds: 1800 });

    const capped = mkDispH({memoryRecall: async () => ({ note: "leaked TOP_SECRET_CONN_VALUE here" }),
      historySearch: async () => ({ blob: "中".repeat(MAIN_BRAIN_MCP_RESULT_MAX_BYTES) }),});
    eq(await capped.call("kulo_memory", { action: "recall", query: "t" }),
      { note: "leaked [已隐藏] here" });
    await expect(capped.call("kulo_memory", { action: "history_search",
      query: "huge" })).rejects.toBeInstanceOf(MainBrainMcpDispatchError);
    await rejC(capped.call("kulo_memory",
      { action: "history_search", query: "huge" }), "main_brain_result_too_large");});});

const agCli = (envId: string, models: ExternalClientConnection["models"]): ExternalClientConnection =>
  ({ id: `antigravity:${envId}`, kind: "antigravity", envId, verifiedAt: 1, models,
    updatedAt: 1 });
const codexCli = (envId = "local"): ExternalClientConnection =>
  ({ id: `codex:${envId}`, kind: "codex", envId, verifiedAt: 1,
    models: [{ id: "gpt-5.4", name: "GPT-5.4", efforts: EFF4 }], updatedAt: 1 });

function baseSetDoc() {
  const doc = KuloSettingsDoc.definition.initial();
  doc.initialized = true;
  doc.roles = { coder: { id: "coder", label: "Coder", whenToUse: "Impl",
    prompt: "Work.", enabled: true, readOnly: false, allowSubagents: false, thinkingLevel: "auto" } };
  doc.model = {baseUrl: "https://api.openai.com/v1", apiMode: "openai-responses",
      defaultProvider: "api-openai", defaultModel: "gpt-5",
    thinkingLevel: "high", contextWindow: 256_000, gatewayDisabled: true,
    compaction: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 24_000,
      backgroundTokens: 32_768 },
    customProviders: [{ id: "api-openai", name: "OpenAI API", api: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        models: [{ id: "gpt-4o-mini", name: "GPT-4o mini" },
          { id: "gpt-5", name: "GPT-5" }] },
      { id: "api-anthropic", name: "Claude API", api: "anthropic-messages",
        baseUrl: "https://api.anthropic.com",
        models: [{ id: "claude-sonnet-4", name: "Claude Sonnet 4" }] },],};
  return doc;}

describe("mainBrain settings backend & Web provider options", () => {
  const multiCli: Record<string, ExternalClientConnection> = {"codex:local": codexCli(),
    "antigravity:linux": agCli("linux",
      [{ id: NEON, name: "Gemini 4 Neon", efforts: EFF3 },
      { id: CARB, name: "Gemini 4 Carbon", efforts: EFF3 }]),
        "antigravity:macmini": agCli("macmini", [
      { id: NEON, name: "Gemini 4 Neon", efforts: EFF4, isDefault: true },
      { id: OPUS, name: "Claude Opus 5.5", efforts: EFF3 },
        { id: FAST, name: "Fast", effortCapability: "unsupported" },]),};

  it("parses, validates, persists, rolls back, clears, and tolerates detached configs (B1)",
    () => {
    eq([parseMainBrainConfig(undefined), parseMainBrainConfig(null)], [undefined, undefined]);
    const mbIso = (modelId = NEON, thinkingLevel = "medium", provider: string = AG) =>
      ({ ...mb(modelId, thinkingLevel, provider), posture: "isolated_brain" as const });
    eq(parseMainBrainConfig({ provider: " acp:antigravity ",
      modelId: " gemini-4-neon ", thinkingLevel: " xhigh " }), mbIso(NEON, "xhigh"));
    eq(parseMainBrainConfig({ provider: AG, modelId: NEON }), mbIso());
    eq(parseMainBrainConfig({ provider: "acp:hermes", modelId: "hermes-1" }),
      { provider: "acp:hermes", modelId: "hermes-1", thinkingLevel: "medium", posture: "isolated_brain" });
    for (const bad of [AG, [], mb("gpt-5", "medium", "openai"), mb("gpt-5", "medium", "acp:codex"),
      mb(""), mb("   "), mb("bad\nmodel"), mb(NEON, ""), mb(NEON, "auto"), mb(NEON, "bad level!"),
      { provider: AG, modelId: NEON, thinkingLevel: null },
        { ...mb(NEON, "high"), extra: true },]) {
      thr(() => parseMainBrainConfig(bad), SettingsUpdateError);}

    const valid = mbIso(NEON,
      "xhigh") as {provider: "acp:antigravity"; modelId: string; thinkingLevel: string; posture: "isolated_brain" };
    thr(() => validateMainBrainConfig(valid, undefined), AG_ERR);
    thr(() => validateMainBrainConfig(valid, { "codex:local": codexCli() }), AG_ERR);
    expect(() => validateMainBrainConfig(valid,
      { "antigravity:local": agCli("local", []) })).toThrow("尚未验证");
    for (const ok of [valid, mb(CARB, "high"), mb(FAST, "off")]) {
      expect(() => validateMainBrainConfig(ok as typeof valid, multiCli)).not.toThrow();}
    for (const [bad, msg] of [[mb("missing-model"), "Antigravity 客户端中不存在模型"],
      [mb(CARB, "xhigh"), "不支持思考强度"],
        [mb(FAST, "high"), "不支持思考强度"],] as const) {
      thr(() => validateMainBrainConfig(bad as typeof valid, multiCli), msg);}

    const doc = baseSetDoc();
    doc.externalClients = multiCli;
    const upd = (p: Record<string, unknown>) => applySettingsBlockUpdate(doc, "model",
      doc.revisions.model, p);
    thr(() => upd({ defaultProvider: AG, defaultModel: NEON }), SettingsUpdateError);
    const rev0 = doc.globalRevision;
    upd({ mainBrain: valid });
    mo(doc.model,
      { mainBrain: valid, defaultProvider: "api-openai", defaultModel: "gpt-5",
      thinkingLevel: "high" });
    eq(toPublicSettingsView(doc, "/tmp/kulo-id").blocks.model.value.mainBrain, valid);

    const rehyd = structuredClone(doc);
    hydrateSettingsFromConfig(rehyd, resolveHubConfig({ stateDir: "/tmp/kulo-test" }));
    mo(rehyd.model,
      { mainBrain: valid, defaultProvider: "api-openai", defaultModel: "gpt-5" });
    is(doc.globalRevision, rev0 + 1);
    const rolled = structuredClone(doc);
    rollbackSettingsToSnapshot(rolled, doc.globalRevision, rolled.globalRevision);
    eq([rolled.model.mainBrain, rolled.model.defaultProvider,
      rolled.model.defaultModel], [undefined, "api-openai", "gpt-5"]);

    upd({ mainBrain: null });
    eq([doc.model.mainBrain, doc.model.defaultProvider], [undefined, "api-openai"]);
    upd({ mainBrain: mb(CARB, "high") });
    upd({ defaultProvider: "api-anthropic", defaultModel: "claude-sonnet-4",
      thinkingLevel: "medium" });
    mo(doc.model, { defaultProvider: "api-anthropic", defaultModel: "claude-sonnet-4" });
    is(doc.model.mainBrain, undefined);

    upd({ mainBrain: mb() });
    delete doc.externalClients;
    const detached = toPublicSettingsView(doc, "/tmp/kulo-id");
    is(detached.blocks.model.value.mainBrain?.modelId, NEON);
    hydrateSettingsFromConfig(doc, resolveHubConfig({ stateDir: "/tmp/kulo-test" }));
    upd({ ...detached.blocks.model.value, contextWindow: 128_000 });
    mo(doc.model, { contextWindow: 128_000, mainBrain: { modelId: NEON } });
    thr(() => upd({ mainBrain: mb(NEON, "high") }), AG_ERR);
    upd({ mainBrain: null, defaultProvider: "api-openai", defaultModel: "gpt-5" });
    is(doc.model.mainBrain, undefined);});

  it("aggregates Web provider group and builds bidirectional patches", () => {
    const doc = baseSetDoc();
    doc.externalClients = multiCli;
    const { buildAntigravityMainBrainGroup: grpFn, withMainBrainProviderGroup: wGrp,
      resolveActiveMainModelSelection: resSel,
      buildMainProviderChangePatch: pChg, buildMainModelChangePatch: mChg,
        buildMainThinkingChangePatch: tChg, pickDefaultMainBrainModel: pDef } = MbOpts;
    const apiVal = toPublicSettingsView(doc, "/tmp/kulo-id").blocks.model.value;
    const apiGrps = buildProviderModelGroups(apiVal, []);
    eq([grpFn(undefined), grpFn({ "codex:local": codexCli() }),
      wGrp(apiGrps, { "codex:local": codexCli() })], [undefined, undefined, apiGrps]);
    eq(grpFn(undefined, mb() as never),
      { providerId: MbOpts.MAIN_BRAIN_ANTIGRAVITY_PROVIDER_ID,
      label: MbOpts.MAIN_BRAIN_ANTIGRAVITY_LABEL, models: [] });

    const grp = grpFn(multiCli)!;
    mo(grp, { providerId: AG, label: "Antigravity" });
    eq(grp.models.map((m) => m.id), [NEON, CARB, OPUS, FAST]);
    const neon = grp.models.find((m) => m.id === NEON)!;
    eq([neon.supportedThinkingLevels, neon.thinkingLevels?.map((l) => l.id),
      neon.thinkingLevels?.map((l) => l.value)], [EFF4, EFF4, EFF4]);
    is(grp.models.find((m) => m.id === OPUS)!.supportedThinkingLevels.length, 3);
    mo(grp.models.find((m) => m.id === FAST),
      { reasoning: false, supportedThinkingLevels: ["off"] });

    const nonDef = { "antigravity:macmini": agCli("macmini",
      [{ id: OPUS, name: "Claude Opus 5.5", efforts: EFF3 },
      { id: NEON, name: "Gemini 4 Neon", efforts: EFF4 }]) };
    eq([pDef(grp.models, multiCli)?.id, pDef(grpFn(nonDef)!.models, nonDef)?.id], [NEON, NEON]);

    const persist = (patch: Record<string, unknown>) => {
      const cur = toPublicSettingsView(doc, "/tmp/kulo-id").blocks.model;
      applySettingsBlockUpdate(doc, "model", cur.revision,
        { ...cur.value, defaultProvider: selectedDefaultProvider(cur.value),
        contextWindow: cur.value.contextWindow ?? 256_000,
        customProviders: cur.value.customProviders ?? [], ...patch });
      return toPublicSettingsView(doc, "/tmp/kulo-id").blocks.model.value;};
    const mkGrps = (c: typeof apiVal) => wGrp(buildProviderModelGroups(c, []),
      doc.externalClients, c.mainBrain);

    let cur = apiVal;
    let groups = mkGrps(cur);
    eq(resSel(cur),
      { providerId: "api-openai", modelId: "gpt-5", thinkingLevel: "high",
      isMainBrain: false });

    const toAg = pChg(cur, AG, groups, doc.externalClients)!;
    eq([toAg, "defaultProvider" in toAg, "defaultModel" in toAg],
      [{ mainBrain: mb(NEON, "high") }, false, false]);
    cur = persist(toAg);
    eq(resSel(cur),
      { providerId: AG, modelId: NEON, thinkingLevel: "high", isMainBrain: true });

    cur = persist(tChg(cur, "xhigh"));
    eq([cur.mainBrain?.thinkingLevel, cur.thinkingLevel], ["xhigh", "high"]);

    groups = mkGrps(cur);
    cur = persist(mChg(cur, OPUS, groups)!);
    mo(cur,
      { mainBrain: mb(OPUS), defaultProvider: "api-openai", defaultModel: "gpt-5" });

    const back = pChg(cur, "api-openai", groups, doc.externalClients)!;
    eq(back,
      { mainBrain: null, defaultProvider: "api-openai", defaultModel: "gpt-5",
      thinkingLevel: "high" });
    cur = persist(back);
    eq([cur.mainBrain, resSel(cur).isMainBrain], [undefined, false]);

    for (const [prov, exp] of [["api-anthropic", "claude-sonnet-4"], ["", ""]] as const) {
      cur = persist(pChg(cur, AG, groups, doc.externalClients)!);
      cur = persist(pChg(cur, prov, groups, doc.externalClients)!);
      eq([cur.mainBrain, cur.defaultProvider, cur.defaultModel], [undefined, prov, exp]);}
    const emptyAg = { "antigravity:local": agCli("local", []) };
    is(pChg(apiVal, AG, wGrp(buildProviderModelGroups(apiVal, []), emptyAg), emptyAg), null);});});

const cardSpec = (actionId: string) => ({root: "root",
  elements: { root: { type: "Card", props: { title: "Deploy" }, children: ["btn"] },
    btn: { type: "Button", props: { label: "Approve", actionId } } },});
const compEnv = (id: string, name: string, rootDir: string, kind: "local" | "reverse-ws" = "local",
    online = true): EnvNodeDescriptor => makeEnvDescriptor({
    id, name, kind, rootDir, online, platform: process.platform === "win32" ? "win32" : "darwin",
    capabilities: ["shell", "files", "worker-isolation", "trusted-host-v1", EXTERNAL_AGENT_EXACT_MODEL_CAPABILITY],});
const mkCli = (kind: "codex" | "antigravity", envId = "local") =>
  ({ id: `${kind}:${envId}`, kind, envId, label: kind, verifiedAt: Date.now(),
    command: kind }) as unknown as ExternalClientConnection;

async function appendWritten(conv: Conversation, requestId: string,
  entry: { kind: string; data?: Record<string, unknown>; model?: unknown[] }) {
  const prevMax = Number((await conv.entries({ order: "descending" }, 1, undefined,
    ctx)).items[0]?.id ?? 0);
  await (await conv.submit({ type: "write", requestId, entry: entry as never },
    ctx)).wait(ctx);
  const created = (await conv.entries({ minEntryId: (prevMax + 1) as EntryId }, 20,
    undefined, ctx)).items.find((e) => Number(e.id) > prevMax && e.kind === entry.kind);
  return created ? Number(created.id) : (() => {
    throw new Error(`Expected ${entry.kind}`); })();}

type UserSrc = {deviceId: string; name: string; kind: "computer" | "android" | "ios" | "watchos" };
const appendU = (conv: Conversation, text: string, requestId: string, source?: UserSrc) =>
  appendWritten(conv, requestId, {kind: KuloUserEntry.kind,
    data: { kuloContentVersion: 1, text, attachments: [], requestId,
      ...(source ? { source } : {}), createdAt: Date.now() },
    model: [{ role: "user", content: text, timestamp: Date.now() }],});

const setMbMode = (harness: Harness, active: boolean) => harness.commit(async (tx) => {
    const d = (await tx.doc(KuloSettingsDoc)).model;
    if (active)
      d.mainBrain = mb();
    else delete d.mainBrain;}, ctx);

const readCtxOnly = async (conv: Conversation) => (await asc(conv)).filter((e) => CoordinatorEventEntry.is(e) &&
    (e.data as Record<string, unknown>)?.contextOnly === true);

const submitCard = async (ui: KuloUiCards, cid: number, callId: string,
  commandId: string, label = "Approve", actionId = "approve") => {
  const c = await ui.show({ title: "Confirm", fallbackText: "Confirm?",
    spec: cardSpec(actionId), actions: [{ id: actionId, label, kind: "submit" }] },
    { conversationId: cid, callId, topicId: "root" });
  const args = { commandId, cardId: c.cardId, revision: c.revision,
    actionId: c.actions[0]!.id, values: {} };
  return { first: await ui.submit(args, { conversationId: cid }), args };};

function stubLocalEnvs(hub: KuloHub, envs: EnvNodeDescriptor[], mockWorkers = false) {
  vi.spyOn(hub.envManager, "listEnvs").mockImplementation(() => structuredClone(envs));
  vi.spyOn(hub.envManager, "getEnvDescriptor").mockImplementation((id) => envs.find((e) => e.id === id));
  if (!mockWorkers)
    return;
  const lid = envs[0]!.id;
  vi.spyOn(hub.envManager, "isLocalEnv").mockImplementation((id) => id === lid ||
    id === "local");
  vi.spyOn(hub.envManager, "pickDefaultWorkerEnvId").mockReturnValue(lid);
  vi.spyOn(hub.envManager, "pickDefaultEnvId").mockReturnValue(lid);
  vi.spyOn(hub.envManager,
    "createWorkerExecutionEnv").mockImplementation(() => ({}) as never);}

const mkGates = (hub: KuloHub): HubRuntimeGates => ({isClosed: () => false,
  isRecovering: () => false, isHandoverBarrierActive: () => false,
  resumeIfNotRecovering: () => hub.harness.resume(), broadcastTickets: anoop,
    recordTicketOutwardAction: anoop, });

async function createHubCtx(opts: {
  roles?: Record<string, RolePreset>; externalClients?: Record<string, ExternalClientConnection>; mockEnvs?: boolean; mainBrain?: boolean } = {}) {
  let apiCalls = 0;
  const { hub, identityDir, localEnvRoot } = await createHubFixture({
    prefix: "kulo-mbp-", provider: "mbp-test", modelId: "mbp-model", enableLocalEnv: true,
    config: { inlineDispatchWaitMs: 0 },
      respond: () => ((apiCalls += 1), textTurn("API reply")),});
  fs.writeFileSync(path.join(identityDir, "SOUL.md"), "# Test Identity\n");
  if (opts.mockEnvs !== false)
    stubLocalEnvs(hub, [compEnv(hub.envManager.localEnvId, "MacMini", localEnvRoot),
    compEnv("macbook", "MacBookPro", td("kulo-b4-rem-"), "reverse-ws")], true);
  await editDoc(hub, KuloSettingsDoc, (doc) => {
    doc.roles = { ...doc.roles, ...opts.roles };
    doc.externalClients = { ...(doc.externalClients ?? {}), ...opts.externalClients };});
  if (opts.mainBrain)
    await setMbMode(hub.harness, true);

  const liveSettings = new LiveSettingsStore(hub.config, identityDir);
  liveSettings.hydrate(JSON.parse(JSON.stringify(await hub.harness.snapshot(KuloSettingsDoc, ctx))));
  const [runtimeGates, turnContext] = [mkGates(hub), new TurnContextReader(hub.harness)];
  const workerTicketTask = createWorkerTicketTask({ onRun: anoop } as never);
  const baseDeps = { harness: hub.harness, envManager: hub.envManager,
    projects: hub.projects, uploads: hub.uploads,
    connectionManager: hub.connectionManager, liveSettings, runtimeGates };
  const ticketDispatch = new DispSvc.TicketDispatchService({
    ...baseDeps, getRootConversation: () => hub.rootConversation,
      inlineDispatchWaitMs: 0, inlineWaiters: new InlineDispatchWaiters(), turnContext,
    workerOps: { workerTicketTask, discardTicketStagedWorkspace: anoop },
  });
  const makeControl = (hostActions: TicketControlPorts["hostActions"] = { execDeps: () => ({}) as never }) =>
    new TicketControlService({...baseDeps, actionConfirmations: hub.actionConfirmations,
      uiCards: hub.uiCards,
        delivery: new HubDeliveryCoordinator(hub.harness), ports: {
        turnContext, watchdog: { untrack: noop },
          hostActions, stagedApply: { discardTicketStagedWorkspace: anoop },
            ticketDispatch,
          reconciler: { isParking: () => false,
            releaseTicketExecution: async () => ({ cleanupPending: false }),
          queueEnvReconcile: anoop } as never,
        mediaJobs: () => ({ list: async () => [], stop: anoop }) as never,
          workerTicketTask, transcribeVoiceAsset: anoop,},});
  return { hub, localEnvRoot, liveSettings, runtimeGates, turnContext,
    workerTicketTask, ticketDispatch, makeControl, getApiCalls: () => apiCalls };}

async function createWakeH(mainBrainActive: boolean) {
  let apiCalls = 0;
  const scripted = createScriptedModels({ provider: "b6-api", modelId: "b6-model",
    respond: () => ((apiCalls += 1), textTurn("[COORDINATOR_OK]")) });
  const clock = { at: Date.UTC(2026, 11, 4, 10) };
  let harness!: Harness;
  const scheduler = reg(new MainCheckinScheduler({
    get harness() { return harness; }, now: () => clock.at, isClosed: () => false,
      isRecovering: () => false, canMutateState: () => true,
    redact: (t) => t, ensureConversationWatched: vi.fn(), resumeIfNotRecovering: () => harness.resume(),}));
  const registry = createRegistry();
  registry.install(scheduler.extension);
  harness = regH(await Harness.open(new MemoryStorage(),
    { models: scripted.models, registry, now: () => clock.at, onWake: noop }, ctx));
  const root = await harness.root(ctx,
    { agent: { model: { provider: "b6-api", modelId: "b6-model" } } });
  await harness.commit(async (tx) => {
    ensureDefaultRootTopic(await tx.doc(KuloStateDoc));
    const a = await tx.doc(AssistantDoc);
    ensureAssistantState(a);
    a.enabled = true;
    a.spark = { enabled: true };}, ctx);
  await setMbMode(harness, mainBrainActive);
  const wakeSvc = reg(new AssistantProactiveWakeService({
    harness, now: () => clock.at, agentName: () => "Kulo", redact: (s) => s,
      canMutateState: () => true, isVoiceCallActive: () => false,
    queueChat: async (_t, fn) => fn(),
      resolveWatchedTopic: async (topicId) => ({ topicId, conversation: root }),
    resumeIfNotRecovering: () => harness.resume(), onItemsChanged: vi.fn(),
      onTopicsChanged: vi.fn(), emitNotification: vi.fn(),}));
  return { harness, root, scheduler, clock, wakeSvc, getApiCalls: () => apiCalls };}

const mkWakeIn = (at: number, id: string, title: string, summary: string) => ({
  situationId: `sit-${id}`, situationKey: `spark:${id}`, title, summary,
    isCritical: false, matchedRules: [], priorUpdatedAt: 0,
  digest: { id: `dig-${id}`, appId: "spark", appLabel: "Spark", category: "message",
    urgency: "high", digest: summary, eventCount: 1, startAt: at, endAt: at, createdAt: at } as never,
  events: [{ title, body: summary, occurredAt: at }] as never,});

describe("B4: Model Dispatch Provenance (originTurn)", () => {
  it("resolves only an unpinned global Kulo choice against a single verified client", () => {
    const clients = ["local", "macbook"].map(id => ({
      ...agCli(id, [{ id: NEON, name: "Gemini 4 Neon", efforts: EFF3 }]), executable: process.execPath,
    }));
    const [local, other] = clients as [ExternalClientConnection, ExternalClientConnection];
    const choice = { defaultModel: "", thinkingLevel: "high" as const, mainBrain: { ...mb(), provider: AG, thinkingLevel: "high" as const } };
    const st = KuloStateDoc.definition.initial();
    const cfg = { model: choice, externalClients: { [local.id]: local } };
    const profile = (assistant: ReturnType<typeof workspaceSelection>) => memberExecutionProfile(assistant, cfg);
    const own = workspaceSelection(st, cfg, "kulo");
    mo(own!, { mainBrain: { clientId: local.id, modelId: NEON, thinkingLevel: "high" } });
    mo(profile(own), { available: true, execution: "external" });
    expect(choice.mainBrain).not.toHaveProperty("clientId");
    for (const externalClients of [{}, { [local.id]: { ...local, verifiedAt: undefined } }, { ...cfg.externalClients, [other.id]: other }])
      mo(profile(workspaceSelection(st, { model: choice, externalClients }, "kulo")), { available: false });
    const explicit = { ...choice, mainBrain: { ...choice.mainBrain, clientId: other.id } };
    const missing = workspaceSelection(st, { ...cfg, model: explicit }, "kulo");
    is(missing?.mainBrain?.clientId, other.id);
    mo(profile(missing), { available: false });
    mo(profile(workspaceSelection(st, cfg, "kulo", { kind: "topic", revision: 1, members: ["kulo"], legacyAssistant: choice })), { available: false });
    ensureDefaultRootTopic(st, "Kulo");
    st.topics.root!.assistant = choice;
    mo(profile(workspaceSelection(st, cfg, "kulo")), { available: false });
    delete st.topics.root!.assistant;
    for (const id of ["kulo", "other"]) {
      (st.workspaceAgents ??= {})[id] = { id, assistant: choice } as never;
      mo(profile(workspaceSelection(st, cfg, id)), { available: false });
    }
  });

  it("validates originTurn bounds and resolveDispatchAgentAndEnv", () => {
    eq([DispSvc.isTrustedManualDispatch({}), DispSvc.isModelDispatch({}),
      DispSvc.hasModelDispatchOrigin({})], [true, false, false]);
    const ot = { conversationId: 3, inputEntryIds: [12, 10, 12] };
    eq([DispSvc.isTrustedManualDispatch({ originTurn: ot }),
      DispSvc.isModelDispatch({ originTurn: ot }),
      DispSvc.hasModelDispatchOrigin({ originTurn: ot }),
        DispSvc.isTrustedManualDispatch({ originToolTaskId: 7 }),],
          [false, true, true, false]);

    eq(DispSvc.normalizeModelOriginTurn(ot, 3),
      { conversationId: 3, inputEntryIds: [10, 12] });
    thr(() => DispSvc.normalizeModelOriginTurn(ot, 4), /当前会话不一致/);
    thr(() => DispSvc.normalizeModelOriginTurn(ot, 3, 99), /不能同时指定/);
    for (const [bad, pat] of [[{ conversationId: 3, inputEntryIds: [] }, /缺少有效输入消息/],
        [{ conversationId: 0, inputEntryIds: [1] }, /来源会话无效/],
      [{ conversationId: 3, inputEntryIds: [-1] }, /无效消息编号/],
        [{ conversationId: 3, inputEntryIds: Array.from(
        { length: DispSvc.MAX_ORIGIN_TURN_INPUT_ENTRY_IDS + 1 }, (_, i) => i + 1) },
          /缺少有效输入消息/],] as const) {
      thr(() => DispSvc.normalizeModelOriginTurn(bad), pat);}

    const mkEnt = (id: number, kind: string, data: Record<string, unknown>) =>
      ({ id: id as EntryId, conversationId: 3, kind, data }) as unknown as EntryRecord;
    const [internal, uA,
      uB] = [mkEnt(5, WorkerRecoveryEntry.kind, { ticketId: "T-0001" }),
      mkEnt(6, KuloUserEntry.kind, { text: "a" }),
        mkEnt(7, KuloUserEntry.kind, { text: "b" })];
    eq(DispSvc.selectOriginTurnControlInputs([internal, uA, uB]).map((e) => Number(e.id)), [7, 6]);
    eq(DispSvc.selectOriginTurnControlInputs([internal]).map((e) => Number(e.id)), [5]);

    const localEnv = compEnv("local", "MacMini", td("kulo-b4-l-"), "local");
    const envs = [localEnv, compEnv("macbook", "MacBookPro", td("kulo-b4-m-"), "reverse-ws")];
    const codexC = mkCli("codex");
    const directId = "member-codex-1";
    const activeRoles: Record<string, RolePreset> = {
      coder: { id: "coder", label: "Coder", prompt: "code", enabled: true,
        dispatchPolicy: { defaultFor: ["coding"] } } as RolePreset,
      researcher: { id: "researcher", label: "Researcher", prompt: "research",
        enabled: true } as RolePreset,};
    const baseP = { commandId: "cmd-plan", title: "Inspect", goal: "Inspect",
      scope: "Read", memberId: directId, taskKind: "coding" as const, envId: "local" };
    const sender = { source: undefined, targetDeviceId: undefined, requestId: undefined,
      text: "帮我看一下代码" };
    const getEnv = (id: string) => envs.find((e) => e.id === id);
    const domain = resolveDispatchDomain({ params: baseP, sender, dispatchSource: {},
      inputAttachmentIds: [], priorUserTurns: [], envs, activeRoles, getEnvDescriptor: getEnv });
    const planArgs = {domain, inputs: [], dispatchSource: {}, envs, localEnvId: "local",
      localEnv, getEnvDescriptor: getEnv,
      isLocalEnv: (id: string) => id === "local", pickDefaultWorkerEnvId: () => "local",};

    const directPlan = resolveDispatchAgentAndEnv({ ...planArgs,
      member: { routing: { role: directId, source: "orchestrator" }, externalBinding: codexC },
      params: { ...baseP, originTurn: { conversationId: 1, inputEntryIds: [10] } },
      modelDispatch: true, sender });
    eq([directPlan.routing, directPlan.routingEnv],
      [expect.objectContaining({ role: directId, source: "orchestrator" }), "local"]);
    const manual = resolveDispatchAgentAndEnv({ ...planArgs, params: baseP,
      member: { routing: { role: directId, source: "manual" }, externalBinding: codexC },
      modelDispatch: false, sender: { ...sender, text: undefined } });
    eq([manual.routing, manual.routingEnv],
      [expect.objectContaining({ role: directId, source: "manual" }), "local"]);});

  it("enforces upload scope, agent intent, sender routing & guards", async () => {
    const fx = await createHubCtx({ roles: {}, externalClients: {} });
    const { hub, ticketDispatch: tdSvc } = fx;
    hub.envManager.getEnvDescriptor("local")!.capabilities.push(
      "external-agents", EXTERNAL_AGENT_CODEX_CHAT_CAPABILITY, EXTERNAL_AGENT_EXACT_MODEL_CAPABILITY);
    hub.envManager.getEnvDescriptor("macbook")!.capabilities.push("external-agents");
    const codex = await saveFixtureMember(hub, "Codex", "codex");
    const mac = await saveFixtureMember(hub, "MacClaude", "claude-code", "macbook");
    fx.liveSettings.hydrate(structuredClone((await hub.harness.snapshot(KuloSettingsDoc, ctx))!));
    const ctrl = fx.makeControl();
    const dMod = (cmd: string, cid: number, ids: number[],
      ex: Record<string, unknown> = {}) =>
      tdSvc.dispatchTicketForModel({ commandId: cmd, title: "T", goal: "G", scope: "S",
        taskKind: "coding", originTurn: { conversationId: cid, inputEntryIds: ids }, ...ex } as never, ctx);
    const dMan = (cmd: string, cid: number,
      ex: Record<string, unknown> = {}) => tdSvc.dispatchTicket(
        { commandId: cmd, title: "T", goal: "G", scope: "S", taskKind: "coding", originConversationId: cid,
          ...ex } as never, ctx);
    const newC = async () => {
      const conv = await hub.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
      const cid = Number(conv.id), id = `dispatch-${cid}`;
      await editDoc(hub, KuloStateDoc, (st) => {
        st.topics[id] = { id, title: "Dispatch", conversationId: cid, createdAt: 1, updatedAt: 1 };
        st.conversationToTopic[String(cid)] = id;
      });
      return conv;
    };
    const [convA, convB] = [await newC(), await newC()];
    const [cidA, cidB] = [Number(convA.id), Number(convB.id)];
    const entryB = await appendU(convB, "请分析附件里的日志", "rb-1");
    const saveB = (name: string, cid: number) => {
      const u = hub.uploads.saveUpload({ name, mimeType: "text/plain",
        bytes: Buffer.from(name), ownerId: `agent:${cid}` });
      return (hub.uploads.bindAttachments([u.id], `conversation:${cid}`,
        `agent:${cid}`), u);};
    const [forUp, ownUp] = [saveB("secret-a.txt", cidA), saveB("allowed-b.txt", cidB)];
    await rejC(dMod("up-f", cidB, [entryB], { attachmentIds: [forUp.id] }),
      "attachment_forbidden", 403);
    await rejC(dMod("up-o", cidB, [entryB], { attachmentIds: [ownUp.id], memberId: codex.id }),
      "member_delegation_denied", 403);
    eq(Object.keys((await snapSt(hub))?.tickets ?? {}), []);
    expect((await dMod("up-o", cidB, [entryB],
      { attachmentIds: [ownUp.id] })).ticket.id).toMatch(/^T-/);
    expect((await dMan("up-m", cidB, { attachmentIds: [forUp.id], memberId: codex.id })).id).toMatch(/^T-/);

    const conv = hub.rootConversation;
    const cid = Number(conv.id);
    const e1 = await appendU(conv, "check build log", "ri-1");
    const modDir = await dMod("uninv", cid, [e1]);
    eq([modDir.ticket.role, (await snapSt(hub))?.tickets[modDir.ticket.id]?.agentAssignment?.source],
      ["kulo", "orchestrator"]);
    await wf(async () => (await snapSt(hub))?.tickets[modDir.ticket.id]?.activeTaskId === undefined ? true : undefined);
    await editDoc(hub, KuloStateDoc, (st) => {
      const t = (st as KuloDurableState).tickets[modDir.ticket.id]!;
      delete t.waiting;
      t.status = "ready";
      t.deliveryClaim = "claimed_inline";
      t.inlineResult = { state: "ready", summary: "inline-only" };
      t.latestReport = { state: "ready", summary: t.inlineResult.summary, at: Date.now() };
      t.finalRelay = { runEpoch: t.runEpoch, taskId: 9, key: workerRelayKey(t), state: "inline" };
    });
    is((await dMod("uninv", cid, [e1])).inlineDelivery?.summary, "inline-only");
    await editDoc(hub, KuloStateDoc, (st) => { st.tickets[modDir.ticket.id].runEpoch++; });
    await rejC(dMod("uninv", cid, [e1]), "ticket_relay_expired", 409);
    const manDir = await dMan("man-dir", cid, { memberId: codex.id });
    eq([manDir.role, (await snapSt(hub))?.tickets[manDir.id]?.agentAssignment?.source],
      [codex.id, "manual"]);

    const e2 = await appendU(conv, "请用 Codex 重构登录", "ri-2");
    await appendU(conv, "chat only", "ri-3");
    await rejC(dMod("wrong", cid, [e2], { memberId: mac.id }), "member_delegation_denied", 403);
    const routed = await dMod("exp-cdx", cid, [e2]);
    mo((await snapSt(hub))?.tickets[routed.ticket.id], {
      role: "kulo", agentAssignment: { agentId: "kulo", source: "explicit", sourceEntryId: e2 },
      executionRoute: { kind: "own", requiredMemberIds: [codex.id] },
    });

    const convS = await newC();
    const cidS = Number(convS.id);
    const macSrc: UserSrc = { deviceId: "macbook", name: "MacBookPro", kind: "computer" };
    const localSrc: UserSrc = { deviceId: "local", name: "MacMini", kind: "computer" };
    const [eMac, eOther] = [await appendU(convS, "检查本机桌面日志", "r-mac", macSrc),
      await appendU(convA, "other-conv", "r-oth")];
    await rejC(dMod("mis", cidS, [eMac], { originConversationId: cidA }),
      "origin_turn_conversation_mismatch", 409);
    const asstId = await appendWritten(convS, "r-asst",
      { kind: AssistantEntry.kind, model: [textTurn("hi")] });
    for (const [ids, code] of [[[eOther], "origin_turn_entries_missing"],
      [[asstId], "agent_assignment_source_missing"]] as const) {
      await rejC(DispSvc.resolveOriginTurnControlInputs(hub.harness,
        { conversationId: cidS, inputEntryIds: [...ids] }, ctx), code, 409);}

    await rejC(dMan("cfl", cidS, { memberId: mac.id, envId: "local" }), "agent_device_conflict",
      400);
    const toSender = await dMod("snd-ok", cidS, [eMac]);
    eq([toSender.ticket.envId, (await snapSt(hub))?.tickets[toSender.ticket.id]?.envBinding],
      ["macbook", "sender_local"]);
    const eLocal = await appendU(convS, "看这里的文件", "r-loc", localSrc);
    await rejC(dMod("amb", cidS, [eMac, eLocal]), "source_device_ambiguous", 409);
    is((await dMod("disamb", cidS, [eMac, eLocal],
      { sourceRequestId: "r-mac" })).ticket.envId, "macbook");
    // A device named in another source's task cannot silently claim the
    // adjacent request. The model can select the source explicitly.
    const named = await appendU(convS, "在 MacBookPro 上查日志", "r-named", macSrc);
    const other = await appendU(convS, "请整理报告", "r-other", localSrc);
    await rejC(dMod("amb-named", cidS, [named, other]), "source_device_ambiguous", 409);

    const convCtx = await newC();
    const cidCtx = Number(convCtx.id);
    const [tA, tB, tC] = [await appendU(convCtx, "run tests", "rc-1", localSrc),
      await appendU(convCtx, "在 MacBookPro 上查配置", "rc-2", localSrc),
      await appendU(convCtx, "check build", "rc-3", localSrc),];
    await rejC(dMan("ctx-a", cidCtx, { memberId: codex.id, envId: "macbook" }),
      "agent_device_conflict", 400);
    expect(tB).toBeGreaterThan(tA);
    is((await dMod("ctx-c", cidCtx, [tC], { envId: "macbook" })).ticket.envId, "macbook");

    const convRec = await newC();
    const cidRec = Number(convRec.id);
    const [first, second] = [
      await dMan("s-1", cidRec, { memberId: codex.id }),
      await dMan("s-2", cidRec, { memberId: codex.id }),
    ];
    // The stubbed worker parks asynchronously. Seed the recovery after it has released the ticket.
    await wf(async () => (await snapSt(hub))?.tickets[first.id]?.activeTaskId === undefined ? true : undefined);
    const startedAt = Date.now();
    await editDoc(hub, KuloStateDoc, (s) => {
      const f = (s as KuloDurableState).tickets[first.id]!;
      f.status = "failed";
      f.recovery = { state: "recovering", attempts: 0, startedAt,
        deadlineAt: startedAt + 600_000, nextAttemptAt: startedAt + 60_000, rootTicketId: f.id };});
    const recId = await appendWritten(convRec, "r-rec", {kind: WorkerRecoveryEntry.kind,
        data: { ticketId: first.id, rootTicketId: first.id, startedAt, attempt: 0,
          runEpoch: 1 },
      model: [{ role: "user", content: "[KULO_WORKER_RECOVERY]",
        timestamp: Date.now() }],});
    const recTurn = { conversationId: cidRec, inputEntryIds: [recId] };
    await rejC(dMod("rec-sc", cidRec, [recId],
      { executeAt: new Date(Date.now() + 3600_000).toISOString(),
      supersedes: [{ ticketId: first.id, reason: "retry" }] }),
        "recovery_schedule_denied", 403);
    await rej(dMod("rec-ns", cidRec, [recId]), /替代方案必须关联原任务/);
    await rejC(ctrl.stopTicket(first.id, "Stop", ctx, "rec-st",
      { originTurn: recTurn }), "recovery_stop_denied", 409);
    await rej(ctrl.closeTicket({ commandId: "rec-cl", ticketId: first.id,
      kind: "abandoned", reason: "give up", originTurn: recTurn }, ctx), /未解决的失败不能在自动恢复中忽略/);
    await rej(ctrl.steerTicket({ commandId: "rec-sr", ticketId: second.id,
      text: "Continue", originTurn: recTurn }), /自动恢复只能推进当前失败任务/);

    const orphan = await hub.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
    await rejC(dMan("missing-origin", 999999, { memberId: codex.id }), "topic_deleted", 404);
    await rejC(dMan("orphan-origin", Number(orphan.id), { memberId: codex.id }), "topic_deleted", 404);

    const autoId = await appendWritten(convRec, "r-auto",
      {kind: CoordinatorEventEntry.kind,
        data: { eventKind: "assistant_proactive_wake", wakeId: "wake-1",
          createdAt: Date.now() },
      model: [{ role: "user", content: "[KULO_PROACTIVE_WAKE]",
        timestamp: Date.now() }],});
    await rejC(ctrl.stopTicket(second.id, "Auto", ctx, "auto-st",
      { originTurn: { conversationId: cidRec, inputEntryIds: [autoId] } }),
        "automatic_stop_denied", 409);
    const userStopId = await appendU(convRec, "stop task", "r-ust");
    is((await ctrl.stopTicket(second.id, "User", ctx, "ust-ok",
      { originTurn: { conversationId: cidRec,
      inputEntryIds: [autoId, userStopId] } })).status, "stopped");});});

describe("B6: Async Wake Gate for ACP Main Brain", () => {
  it("gates orchestrator wakes, relays events, routes UI cards & API wakes", async () => {
    const st = {
      topics: { root: { conversationId: 1 }, t1: { conversationId: 2 } },
      conversationToTopic: { "1": "root", "2": "t1" },
        conversationToTicket: { "10": "T-0001" },
        conversationToSubagent: { "11": "sub-1" },};
    for (const [acpOn, cid, exp] of [[false, 1, false], [true, 1, true],
      [true, 2, true], [true, 10, false], [true, 11, false]] as const) {
      is(shouldSubmitAsContextOnlyWrite(acpOn, cid, st), exp);}
    const draft = buildContextOnlyWriteEntry("[KULO_TEST_WAKE]",
      CoordinatorEventEntry.kind, { eventKind: "assistant_proactive_wake" });
    mo(draft, { kind: CoordinatorEventEntry.kind, data: { contextOnly: true } });
    expect(draft.model).toHaveLength(1);

    const fxAcp = await createWakeH(true);
    const convId = Number(fxAcp.root.id);
    const checkin = await fxAcp.scheduler.create({
      domain: "general", topicId: "root", boundConversationId: convId, enabled: true,
      title: "Morning review", instruction: "Check open items",
        schedule: { kind: "interval", everySeconds: 1800 },});
    fxAcp.clock.at += 1800 * 1000;
    fxAcp.harness.resume();
    await vi.waitFor(async () => is(
      (await readCtxOnly(fxAcp.root)).some((e) => e.data.eventKind === "main_scheduled_checkin" &&
      e.data.checkinId === checkin.id), true), { timeout: 3_000 });
    is((await fxAcp.wakeSvc.executeWake(mkWakeIn(fxAcp.clock.at, "acp-1",
      "Build finished", "CI failed"))).status, "woken");

    const relayEntry = { kind: WorkerRelayEntry.kind,
      data: { ticketId: "T-0099", title: "Run tests", role: "coder", state: "ready",
      summary: "all passed", deliverable: null, question: null } };
    const subRelay = (content: unknown) => fxAcp.harness.commit((tx) => submitAutomaticChatInput(tx,
      fxAcp.root,
        {type: "input", whenBusy: "followUp", requestId: "kulo:worker-relay:T-0099:1",
        content: content as never, entry: relayEntry,}), ctx);
    expect(await subRelay([{ type: "text",
      text: "[KULO_WORKER_RELAY] Task T-0099 completed." },
      { type: "text", text: "Summary: all passed." }])).toBeDefined();
    is(await subRelay("[KULO_WORKER_RELAY] duplicate"), undefined);

    fxAcp.harness.resume();
    await sleep(80);
    eq([fxAcp.getApiCalls(),
      (await fxAcp.harness.inspect(ctx)).tasks.filter((t) => t.name === "pi.generation").length], [0, 0]);

    const written = await readCtxOnly(fxAcp.root);
    eq(written.map((e) => e.data.eventKind),
      expect.arrayContaining(["main_scheduled_checkin", "assistant_proactive_wake"]));
    const relayW = written.find((e) => e.data.sourceEntryKind === WorkerRelayEntry.kind)!;
    mo(relayW.data, { sourceEntryKind: WorkerRelayEntry.kind, ticketId: "T-0099" });
    hasAll((relayW.model?.[0] as { content?: string } | undefined)?.content ?? "",
      ["[KULO_WORKER_RELAY] Task T-0099 completed.", "Summary: all passed."]);
    expect(extractDisplayMessages((await fxAcp.root.entries({ order: "ascending" }, 100,
      undefined, ctx)).items, fxAcp.root.id)).toHaveLength(0);

    const captured: string[] = [];
    const localEnv = compEnv("local", "MacMini", "/tmp", "local");
    const agyCli = { ...mkCli("antigravity"), models: [{ id: NEON, name: "Neon" }] };
    const runner = reg(new MainBrainAcpRunner({harness: fxAcp.harness, envManager: {
        localEnvId: "local", listEnvs: () => [localEnv],
          getEnvDescriptor: (id) => (id === "local" ? localEnv : undefined),
        requestExternalAgent: async (_envId: string,
          r: ExternalAgentRequest): Promise<ExternalAgentResponse> => {
          r.operation === "run" && captured.push(r.prompt);
          const rid = r.operation === "run" ? r.requestId : "run";
          const tid = r.operation === "run" ? r.taskId : "t";
          const ep = r.operation === "run" ? r.runEpoch : 1;
          return { type: "run",
            run: { id: rid, taskId: tid, runEpoch: ep, state: "completed", kind: "antigravity",
            text: "收到。", sessionId: "acp-sess-1", events: [], permissions: [], nextSequence: 1 } };},},
              getSettings: () => ({
        model: { defaultProvider: "b6-api", defaultModel: "b6-model",
          thinkingLevel: "medium", mainBrain: mb() }, roles: {},
            externalClients: { [agyCli.id]: agyCli },
          presentation: { agentName: "Kulo" },}), listProjects: async () => [],
            readSoul: async () => ({}),
        onLiveChange: noop, pollIntervalMs: 10,}));

    const userId = await appendU(fxAcp.root, "最近有什么新提醒吗？", "req-next-user");
    await runner.enqueueTurn({ topicId: "root", conversationId: convId,
      inputEntryId: userId, promptText: "最近有什么新提醒吗？", requestId: "req-next-user" }).done;
    expect(captured).toHaveLength(1);
    hasAll(captured[0]!, ["[系统事件]", "[KULO_MAIN_CHECKIN]", "[KULO_ASSISTANT_WAKE]", "最近有什么新提醒吗？"]);

    const onAcpCard = vi.fn();
    const uiAcp = new KuloUiCards({ harness: fxAcp.harness,
      isAcpMainBrainActive: () => true, onAcpMainBrainCardTurn: onAcpCard });
    const subAcp = await submitCard(uiAcp, convId, "call-card-1", "cmd-card-acp-1");
    eq([subAcp.first.status,
      (await uiAcp.submit(subAcp.args, { conversationId: convId })).deduplicated],
      ["submitted", true]);
    fxAcp.harness.resume();
    await sleep(80);
    eq([fxAcp.getApiCalls(), onAcpCard.mock.calls.length], [0, 1]);
    const payload = onAcpCard.mock.calls[0]![0];
    mo(payload,
      { topicId: "root", conversationId: convId,
      requestId: `kulo:ui-action:${convId}:cmd-card-acp-1`,
      inputEntryId: expect.any(Number), promptText: expect.stringContaining('"type":"kulo.ui.action"') });
    is((await asc(fxAcp.root)).find((e) => KuloUserEntry.is(e) &&
      Number(e.id) === payload.inputEntryId)?.model?.[0]?.role, "user");

    const fxApi = await createWakeH(false);
    is((await fxApi.wakeSvc.executeWake(mkWakeIn(fxApi.clock.at, "api-1", "API alert",
      "Normal"))).status, "woken");
    await vi.waitFor(() => expect(fxApi.getApiCalls()).toBeGreaterThanOrEqual(1),
      { timeout: 4_000 });
    const apiWake = (await asc(fxApi.root, 50)).find((e) => CoordinatorEventEntry.is(e) &&
      e.data.eventKind === "assistant_proactive_wake");
    is((apiWake?.data as Record<string, unknown> | undefined)?.contextOnly, undefined);

    const callsBefore = fxApi.getApiCalls();
    const onAcpApi = vi.fn();
    await submitCard(new KuloUiCards({ harness: fxApi.harness,
      isAcpMainBrainActive: () => false,
      onAcpMainBrainCardTurn: onAcpApi }), Number(fxApi.root.id), "call-card-api-1", "cmd-card-api-1");
    expect(onAcpApi).not.toHaveBeenCalled();
    fxApi.harness.resume();
    await vi.waitFor(() => expect(fxApi.getApiCalls()).toBeGreaterThan(callsBefore),
      { timeout: 4_000 });});

  it("writes context-only entries in ACP mode for host/control/reconciler", async () => {
    const fx = await createHubCtx({ mockEnvs: false, mainBrain: true });
    const { hub, localEnvRoot, runtimeGates, turnContext,
      workerTicketTask } = fx;
    const [conv, workerConv] = [hub.rootConversation,
      await hub.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx)];
    const [convId, ticketId] = [Number(conv.id), "T-0001"];
    await editDoc(hub, KuloStateDoc, (state) => {
      ensureDefaultRootTopic(state);
      state.tickets[ticketId] = {id: ticketId, commandId: "cmd-b6-1",
        title: "Deploy check", goal: "Check", scope: "deploy", role: "coder", status: "running",
            envId: hub.envManager.localEnvId, executionDomain: "computer", workspaceDir: localEnvRoot,
        readOnly: false, workerConversationId: Number(workerConv.id), runEpoch: 1, createdAt: Date.now(),
        updatedAt: Date.now(), accumulatedRunningMs: 0, originTopicId: "root",
          originConversationId: convId,};
      state.conversationToTicket[String(workerConv.id)] = ticketId;});
    await hub.harness.commit(async tx => {
      (await tx.doc(KuloStateDoc)).tickets[ticketId]!.relayOwnerKey = await workerRelayOwnerKey(tx, convId);
    }, ctx);

    const hostActions = new HubHostActions({
      harness: hub.harness, envManager: hub.envManager, projects: hub.projects,
      actionConfirmations: hub.actionConfirmations, connectionManager: hub.connectionManager,
      inlineWaiters: new InlineDispatchWaiters(), runtimeGates, turnContext, steerTicket: anoop,});
    const mkHostReq = (fingerprint: string,
      extra: Record<string, unknown>) => hub.actionConfirmations.createPendingOrchestratorRequest({
      conversationId: convId, kind: "host_action", fingerprint,
      payload: { kind: "host_action", envId: hub.envManager.localEnvId,
        envName: "MacMini", executionMode: "trusted", ...extra } as never,}, ctx);
    const pendingReq = await mkHostReq("fp-b6-1",
      { summary: "Restart nginx", commands: ["echo ok"], ticketId, runEpoch: 1,
        requestId: "call-b6-1" });
    const setT = (patch: Record<string, unknown>) => editDoc(hub, KuloStateDoc,
      (s) => Object.assign(s.tickets[ticketId]!, patch));
    await setT({ status: "waiting",
      waiting: { reason: "coordinator", since: Date.now(), detail: "Restart nginx",
      waitToken: `host-action-req:${pendingReq.id}`, requestId: pendingReq.id } });
    await hostActions.relayRequest(ticketId);

    vi.spyOn(hub.envManager, "requestHostAction").mockResolvedValue({ ok: true,
      exitCode: 0, stdout: "done", stderr: "" } as never);
    const directReq = await mkHostReq("fp-b6-direct",
      { summary: "Check uptime", commands: ["uptime"] });
    const approvedDirect = await hub.actionConfirmations.resolveProgrammatically(directReq.id,
      { status: "approved", selectedChoiceId: "confirm", resultSummary: "ok",
        markExecuted: false }, ctx);
    await hostActions.executeResolvedHostAction(approvedDirect!, convId);
    await fx.makeControl({ execDeps: () => hostActions.execDeps() }).steerTicket(
      { ticketId, commandId: "cmd-b6-manual-detail", text: "先检查配置文件再重启" }, ctx);

    const connection = await hub.connectionManager.registerDevice({ driverId: "gh", deviceId: hub.envManager.localEnvId,
      profile: "fixture", accountFingerprint: "a".repeat(64), allAgentsAvailable: true });
    const ticket = (await hub.harness.snapshot(KuloStateDoc, ctx))!.tickets[ticketId]!;
    const request = hub.connectionManager.requestAccess({ ticketId, conversationId: ticket.workerConversationId,
      runEpoch: ticket.runEpoch, connectionId: connection.id, reason: "Read issue", requestId: "conn-req-b6" });
    const connReqSpy = vi.spyOn(hub.connectionManager, "getRequest");
    const reconciler = new TicketReconciler({
      harness: hub.harness, envManager: hub.envManager, projects: hub.projects,
      connectionManager: hub.connectionManager, runtimeGates,
      ports: {
        watchdog: { untrack: noop },
          computer: { onTicketEnded: () => [] },
        hostActions: { relayRequest: anoop },
          connectionsBridge: { resumeConnectionDecision: anoop },
        stagedApply: { discardTicketStagedWorkspace: async () => false },
          mediaJobs: () => ({ list: async () => [], stop: anoop }) as never,
        workerTicketTask, notifyInlineWaiters: noop,
          ensureTopicWatchedByConversation: anoop, broadcastProjects: anoop,
          steerTicket: async () => ({} as never),},});
    await setT({ status: "waiting", waiting: { reason: "connection", since: Date.now(),
      waitToken: request.id } });
    await reconciler.relayConnectionRequest(ticketId);
    expect(connReqSpy).toHaveBeenCalled();

    await setT({ status: "running", waiting: undefined,
      latestReport: { state: "blocked", summary: "Need staging credentials",
      question: "Use staging?", at: Date.now() } });
    await reconciler.parkTicket(ticketId,
      { reason: "coordinator", since: Date.now(), detail: "Use staging?" });

    hub.harness.resume();
    await sleep(80);
    is(fx.getApiCalls(), 0);
    const written = await readCtxOnly(conv);
    eq(written.map((e) => e.data.eventKind),
      expect.arrayContaining(["host_action_request", "host_action_result",
      "user_task_instruction", "connection_request"]));
    is(written.some((e) => e.data.ticketId === ticketId &&
      (e.data as Record<string, unknown>).state === "blocked"), true);
    expect(extractDisplayMessages(await asc(conv), conv.id)).toHaveLength(0);});});

describe("Run Health Turn Guard", () => {
  it("exports turn budgets, caps subagents & reminds near maxTurns", async () => {
    eq([RhPol.ORCHESTRATOR_MAX_TURNS, RhPol.WORKER_MAX_TURNS,
      RhPol.WRAP_UP_MARGIN_TURNS, RhPol.SUBAGENT_MAX_TURNS,
      RhPol.SETTINGS_ASSISTANT_MAX_TURNS], [60, 120, 2, 25, 25]);
    eq(["orchestrator", "worker", "subagent"].map((r) => RhPol.resolveRoleTurnBudget(r as never)), [
      { maxTurns: 60, wrapUpTurn: 58 }, { maxTurns: 120, wrapUpTurn: 118 },
        { maxTurns: 25, wrapUpTurn: 23 },]);
    eq([RhPol.resolveRoleTurnBudget("subagent", 120).maxTurns,
      RhPol.resolveRoleTurnBudget("subagent", 10).maxTurns], [25, 10]);

    const dir = td("kulo-rh-");
    const seen: string[] = [];
    const scripted = createScriptedModels({provider: "rh-min", modelId: "m1", fallback: [
        () => toolTurn("ping", {}, "c1"),
        (c) => (seen.push(JSON.stringify(c.messages)), toolTurn("ping", {}, "c2")),
        (c) => (seen.push(JSON.stringify(c.messages)), textTurn("done")),],});
    const storage = reg(await openNodeSqliteStorage(path.join(dir, "test.sqlite")) as any);
    const runHealth = reg(createRunHealthController({ resolveRole: () => "orchestrator" }));
    const pingExt = defineExtension({name: "test-ping",
      tools: [defineTool({ name: "ping", description: "ping", parameters: obj({}),
        execute: async () => ({ output: [{ type: "text", text: "pong" }] }) })],});
    const registry = createRegistry();
    registry.install(runHealth.extension);
    registry.install(pingExt);
    const harness = regH(await Harness.open(storage,
      { models: scripted.models, registry }, ctx));
    const conv = await harness.root(ctx,
      { agent: { model: { provider: "rh-min", modelId: "m1" },
      extensions: [runHealth.extension, pingExt], maxTurns: 4 } });
    await (await conv.submit({ type: "input", content: "go" }, ctx)).wait(ctx);
    eq([seen.length, seen[0]!.includes("[KULO_RUN_HEALTH]"),
      seen[1]!.includes("[KULO_RUN_HEALTH]"), seen[1]!.includes("2/4")], [2, false, true, true]);});});

async function enableMb(hub: KuloHub) {
  const v = hub.getSettingsView().blocks.model;
  await hub.updateSettingsBlock("model", v.revision, { ...v.value, mainBrain: mb() },
    ctx);}

const ORIG_SET_MB_HANDLER = EnvManager.prototype.setMainBrainToolHandler;
// A resumed client receives prior user snippets in the living-summary delta.
// Route the fake's commands by the actual turn, not by quoted instructions.
const currentPrompt = (text: string) => text.replace(/^<kulo_context_delta>\n[\s\S]*?\n<\/kulo_context_delta>\n\n/, "");

async function createMbFx(opts: {
  enableMainBrain?: boolean; antigravityOnline?: boolean; enableLocalEnv?: boolean;
  rejectSteer?: boolean;
  onAcpTurn: (turn: FakeAcpTurnContext) => void | Promise<void>;}) {let [apiCalls,
    reqSeq] = [0, 0];
  let mbHandler: MainBrainToolHandler | undefined;
  vi.spyOn(EnvManager.prototype,
    "setMainBrainToolHandler").mockImplementation(function (this: EnvManager, h) {
    mbHandler = h;
    ORIG_SET_MB_HANDLER.call(this, h);});

  const externalClients: Record<string, ExternalClientConnection> = {"antigravity:local": {
      id: "antigravity:local", kind: "antigravity", envId: "local", label: "Antigravity @ Local",
      executable: process.execPath, verifiedAt: Date.now(), updatedAt: Date.now(),
      models: [{ id: NEON, name: "Gemini 4 Neon", efforts: EFF3,
        effortCapability: "supported", isDefault: true }],},};
  const roles: Record<string, RolePreset> = {codex: {
      id: "codex", label: "Codex Worker", whenToUse: "Local checks", prompt: "Do task.", enabled: true,
      readOnly: true, allowSubagents: false, provider: "native-client-only", modelId: "codex-native",
      external: { kind: "codex", envId: "local", verifiedAt: Date.now() },},};
  const fx = await createHubFixture({prefix: "kulo-mb-e2e-", provider: "openai",
    modelId: "hub-model",
      enableLocalEnv: opts.enableLocalEnv ?? false, config: { model: { apiKey: "" },
        roles }, respond: () => ((apiCalls += 1), textTurn("got-polaris")),});
  const { hub, localEnvRoot: envRoot } = fx;
  await editDoc(hub, KuloSettingsDoc, (doc) => {
    doc.externalClients = structuredClone(externalClients); });
  if (opts.enableMainBrain !== false) {
    await enableMb(hub);} else {
    const v = hub.getSettingsView().blocks.model;
    await hub.updateSettingsBlock("model", v.revision, { ...v.value }, ctx);}
  stubLocalEnvs(hub, [compEnv("local", "Local Mac", envRoot, "local", opts.antigravityOnline !== false)]);

  const member = await saveFixtureMember(hub, "Codex", "codex");
  const acp = createFakeAcpPipe({ onTurn: opts.onAcpTurn });
  const extSvc = mkSvc(envRoot, acp, async (inv) => {
    if (!mbHandler) {
    throw new Error("No main brain handler");}
    return mbHandler(inv);});
  const extRuns = new Map<string, Pick<ExternalAgentRun, "taskId" | "runEpoch" | "kind" | "confirmedModelId">>();
  vi.spyOn(hub.envManager, "requestExternalAgent").mockImplementation(
    async (_envId: string, r: ExternalAgentRequest,
      sig?: AbortSignal): Promise<ExternalAgentResponse> => {
      if (r.operation === "probe" && r.binding.kind === "antigravity") return {
        type: "detection", detection: {
          kind: "antigravity", installed: true, authenticated: true, executable: process.execPath,
          capabilities: { models: true, permissions: true, collaboration: true, resume: true, cancel: true, terminalEvidence: "native" },
          models: externalClients["antigravity:local"]!.models,
        },
      };
      if (r.operation === "run" && !r.mainBrain) {
        extRuns.set(r.requestId,
          { taskId: r.taskId, runEpoch: r.runEpoch, kind: r.binding.kind, confirmedModelId: r.modelId });
        return { type: "run",
          run: { id: r.requestId, taskId: r.taskId, runEpoch: r.runEpoch,
          kind: r.binding.kind, confirmedModelId: r.modelId, state: "running", text: "", events: [],
          permissions: [], nextSequence: 1, quiescent: false } };}
      if ((r.operation === "inspect" || r.operation === "cancel" ||
        r.operation === "close") &&
          !r.runId.startsWith("mb-")) {const m = extRuns.get(r.runId) ??
          { taskId: "ext-worker", runEpoch: 1, kind: "codex" as const, confirmedModelId: undefined };
        return { type: "run",
          run: { id: r.runId, taskId: m.taskId, runEpoch: m.runEpoch, kind: m.kind,
          state: "completed", confirmedModelId: m.confirmedModelId ?? "mock-model-default", text: "log-ok", events: [], permissions: [],
            nextSequence: 1, quiescent: true } };
      }
      if (opts.rejectSteer && r.operation === "steer") {
        throw new Error("External agent run is no longer active");}
      return extSvc.request(r, sig);},);
  const waitV = (pred: (v: Awaited<ReturnType<typeof viewOf>>) => boolean,
    tid = "root") => wf(async () => {
      const v = await viewOf(hub, tid);
      return pred(v) ? v : undefined;}, 6_000);
  const waitR = (match: string, tid = "root") => waitV(
    (v) => v.messages.some((m) => m.role === "assistant" && m.text.includes(match)) &&
      !v.live.busy, tid);
  const waitF = (match?: string) => waitV((v) => !v.live.busy &&
    Boolean(v.live.runFailure) &&
    (!match || Boolean(v.live.runFailure!.detail?.includes(match))));
  const snd = (t: string,
    o: Parameters<KuloHub["sendUserMessage"]>[1] = {}) => send(hub, t,
    { requestId: o.requestId ?? `r-${++reqSeq}`, ...o });
  const ask = async (t: string, match: string,
    o: Parameters<KuloHub["sendUserMessage"]>[1] = {}) => {
    await snd(t, o);
    return waitR(match, o.topicId);};
  const asset = (name: string, mimeType: string, bytes: Buffer, tr?: string,
    dur?: number) => {
    const a = hub.uploads.saveUpload({name, mimeType, bytes, ownerId: "local",
      ...(tr !== undefined ? { presentation: "voice" as const } : {}),
        ...(dur !== undefined ? { recordedDuration: dur } : {}),});
    return tr !== undefined ? hub.uploads.saveTranscript(a.id,
      { text: tr, status: "ready" }) : a;};
  const mbSession = async (cid: number) => (await hub.harness.snapshot(
    MainBrainStateDoc, ctx))?.sessions?.[String(cid)];
  return {hub, acp, member, api: () => apiCalls, mbSession, waitV, waitR, waitF, send: snd, ask,
    asset, p: (i: number) => acp.seenPrompts[i]!, st: () => snapSt(hub),
      vw: (tid = "root") => viewOf(hub, tid),};}

describe("ACP Main Brain Hub end-to-end integration", () => {
  it("keeps the same Antigravity turn open to correct empty memory arguments without replaying the chat", async () => {
    const pending = def<FakeAcpTurnContext>();
    const f = await createMbFx({ onAcpTurn: turn => pending.resolve(turn) });
    const recent = vi.spyOn(f.hub.memoryRuntime.builtinMemory.history, "recent");
    await f.send("回顾一下这段对话");
    const turn = await pending.promise;
    const invoke = async (id: number, args: Record<string, unknown>) => {
      const toolCallId = `memory-${id}`;
      f.acp.emit({
        jsonrpc: "2.0", id: toolCallId, method: "session/request_permission",
        params: {
          sessionId: turn.sessionId,
          toolCall: { toolCallId, kind: "execute", name: "call_mcp_tool", title: "MCP Tool kulo_memory",
            rawInput: { ServerName: "kulo-brain", ToolName: "kulo_memory", Arguments: args } },
          options: [{ optionId: "once", kind: "allow_once", name: "Allow once" },
            { optionId: "deny", kind: "reject_once", name: "Deny" }],
        },
      });
      const permission = await wf(() => f.acp.sent.find(m => m.id === toolCallId));
      expect(permission.result).toMatchObject({ outcome: { outcome: "selected", optionId: "once" } });
      return (await turnMcp(turn, id, "kulo_memory", args)).body.result;
    };
    expect(await invoke(1, {})).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/action.*history_recent/) }] });
    expect(recent).not.toHaveBeenCalled();
    const corrected = await invoke(2, { action: "history_recent", limit: 8 });
    expect(corrected).toMatchObject({ content: [{ type: "text", text: expect.stringContaining('"matches"') }] });
    expect(corrected).not.toHaveProperty("isError", true);
    expect(recent).toHaveBeenCalledTimes(1);
    done(turn, "目前还没有更早的消息。");
    const view = await f.waitR("目前还没有更早的消息");
    expect(view.live.runFailure).toBeUndefined();
    expect(view.messages.map(m => [m.role, m.text])).toEqual([["user", "回顾一下这段对话"], ["assistant", "目前还没有更早的消息。"]]);
    expect(f.acp.seenPrompts).toHaveLength(1);
    expect(f.api()).toBe(0);
  });

  it("streams ACP turns (W1.1), retries idempotently (B2), MCP tools (W1.3), UI cards, API reset",
    async () => {
    const liveLog: LiveStreamState[] = [];
    const frames: Array<{ busy: boolean; asst: number }> = [];
    const [waitDisp, waitTxt] = [def(), def()];
    let [turns, cardSeen] = [0, false];
    let [retainR, recallR, badAttR, dispR]: Array<Record<string, unknown> | undefined> = [];

    const f = await createMbFx({onAcpTurn: async (turn) => {
      turns += 1;
        if (turns === 1) {
          turn.emitThought("think-1");
          await sleep(40);
          turn.emitText("hi-kulo seamless-preview");
          await sleep(30);} else
            if (turns === 2) {
            turn.emitTool("Run mcp_kulo-brain_kulo_memory");
          retainR = (await turnMcp(turn, 1, "kulo_memory",
            { action: "retain", content: "hotpot-wed" })).body;
          recallR = (await turnMcp(turn, 2, "kulo_memory",
            { action: "recall", query: "hotpot" })).body;
          await waitDisp.promise;
          turn.emitTool("Run mcp_kulo-brain_kulo_dispatch");
          badAttR = (await turnMcp(turn, 3, "kulo_dispatch",
            { goal: "peek", read_only: true,
            attachments: ["att-unowned-999"] })).body;
          dispR = (await turnMcp(turn, 4, "kulo_dispatch",
            { goal: "check-local-log", read_only: true })).body;
          await waitTxt.promise;
          turn.emitText("saved-and-dispatched body-reply");
          await sleep(40);} else
            if (turn.promptText.includes("[KULO_WORKER_RELAY]")) {
            turn.emitText("[COORDINATOR_OK]");} else
            if (turn.promptText.includes('"type":"kulo.ui.action"')) {
            cardSeen = true;
          turn.emitText("card-ack");}
        turn.finish("end_turn");},});
    regC(f.hub.subscribe({onTopicView: (_tid, msgs,
        live) => (liveLog.push(structuredClone(live)), frames.push({ busy: live.busy,
        asst: msgs.filter((m) => m.role === "assistant").length })),}));

    const v1 = await f.ask("hi", "hi-kulo", { requestId: "req-e2e-1" });
    eq([f.api(), turns, v1.messages.map((m) => m.role)], [0, 1, ["user", "assistant"]]);
    is(liveLog.some((l) => l.busy && l.streamingThinking?.includes("think-1")), true);

    const firstBusy = frames.findIndex((x) => x.busy);
    expect(firstBusy).toBeGreaterThanOrEqual(0);
    eq([frames.slice(firstBusy).some((x) => !x.busy && x.asst === 0), frames.at(-1)],
      [false, { busy: false, asst: 1 }]);
    await wf(async () => ((await f.st())?.topics?.root?.lastMessagePreview?.includes("seamless-preview") ? true : undefined));

    const bind = await f.mbSession(v1.conversationId);
    mo(bind,
      { clientId: "antigravity:local", sessionId: expect.stringMatching(/^acp-sess-/) });
    expect(bind?.syncedThroughEntryId).toBeGreaterThan(0);

    await f.send("hi", { requestId: "req-e2e-1" });
    eq([(await f.vw()).messages.filter((m) => m.role === "user").length, turns], [1, 1]);

    await f.send("remember hotpot and ask codex");
    const memV = await f.waitV((v) => v.live.activeTools.length > 0);
    mo(memV.live.activeTools, [{ name: "kulo_memory",
      actionMeta: { category: "other", labelKey: "memory_access", status: "running" } }]);
    noSub(JSON.stringify(memV.live), ["mcp_kulo-brain_"]);

    waitDisp.resolve();
    mo((await f.waitV((v) => v.live.activeTools.some((t) => t.name === "kulo_dispatch"))).live.activeTools,
      [{ actionMeta: { labelKey: "kulo_dispatch" } }]);

    waitTxt.resolve();
    const strV = await f.waitV((v) => Boolean(v.live.streamingText?.includes("body-reply")) ||
      v.messages.filter((m) => m.role === "assistant").length >= 2);
    eq(strV.live.activeTools, []);
    await f.waitR("saved-and-dispatched");
    expect(mcpTxt(retainR)).not.toContain("pending_review");
    eq([mcpTxt(retainR).includes("builtin"), mcpTxt(recallR).includes("hotpot-wed"),
      (badAttR?.result as { isError?: boolean })?.isError,
        mcpTxt(dispR).includes("ticket"), ], [true, true, true, true]);
    mo(Object.values((await f.st())?.tickets ?? {})[0],
      { originConversationId: 1, goal: "remember hotpot and ask codex", contextSummary: expect.stringContaining("check-local-log") });

    await submitCard(f.hub.uiCards, 1, "call-card-e2e-1", "cmd-card-e2e-1", "OK", "ok");
    await f.waitR("card-ack");
    eq([cardSeen, f.api(), f.hub.getSettingsView().blocks.model.value.mainBrain?.provider], [true, 0, AG]);

    const mc = f.hub.modelConfiguration;
    const draft = await mc.prepare({ clientId: "test-client", name: "Local API",
      api: "openai-completions", baseUrl: "http://127.0.0.1:11434/v1" });
    const upd = await mc.updateDraft({
      clientId: "test-client", draftId: draft.id, expectedRevision: draft.revision,
      provider: { ...draft.provider, authMode: "none",
        models: [{ id: "qwen3-test", name: "Qwen3" }] },
        selectedModelIds: ["qwen3-test"], defaultModelId: "qwen3-test",});
    const saved = await mc.save({ clientId: "test-client", draftId: upd.id,
      expectedRevision: upd.revision, commandId: "cmd-save-default-api-1" });
    mo(saved.settings.blocks.model.value,
      { defaultProvider: upd.provider.id, defaultModel: "qwen3-test" });
    is(saved.settings.blocks.model.value.mainBrain, undefined);});

  it("cancels active turns (B3), advances sync on voice abort/retry, clears busy on fail",
    async () => {
    let [idx, cancelHit] = [0, false];
    const [firstStr, s1, s2] = [def(), def(), def()];
    const f = await createMbFx({onAcpTurn: (turn) => {
      idx += 1;
        if (idx === 1) {
          turn.emitThought("thinking...");
          turn.emitText("partial...");
          firstStr.resolve();
          turn.onCancel(() => ((cancelHit = true), turn.finish("cancelled")));} else
            if (idx === 6) {
          turn.emitText("voice-part...");
          s1.resolve();
          turn.onCancel(() => turn.finish("cancelled"));} else
            if (idx === 7 && !turn.isSteer) {
          turn.emitText("got-hey-bro,");
          s2.resolve();} else {
            const map: Record<number, string> = { 2: "retry-voice-ok", 3: "followup-ok",
            5: "will-fail-commit" };
          if (idx !== 4)
            turn.emitText(turn.isSteer ? "saw-steered-log" : map[idx] ?? "done");
          turn.finish("end_turn");}},});

    const voice = f.asset("abort-voice.wav", "audio/wav", WAV_0, "aborted-voice-retry-text");
    await f.send("", { attachments: [voice], source: IPH });
    await firstStr.promise;
    const activeCursor = (await f.hub.getTopicView()).runCursor!;
    await f.hub.abortForegroundTurn("root", ctx, undefined, undefined, IPH);

    const afterAb = await f.waitV((cur) => !cur.live.busy &&
      cur.messages.some((m) => m.role === "system_note" && m.text.includes("已停止回复")));
    expect(afterAb.runCursor).toMatchObject({ runId: activeCursor.runId, phase: "aborted" });
    eq([cancelHit || f.acp.cancelCount > 0,
      afterAb.messages.filter((m) => m.role === "assistant").length], [true, 0]);
    const bind = await f.mbSession(afterAb.conversationId);
    expect(bind?.sessionId).toMatch(/^acp-sess-/);
    expect(bind?.syncedThroughEntryId).toBeGreaterThanOrEqual(afterAb.messages.find((m) => m.role === "user")!.id);

    eq(await f.hub.retryTurn("root", "req-retry-v1", ctx), { retried: true });
    await f.waitR("retry-voice-ok");
    hasAll(f.p(1), ["[KULO_TURN_ABORTED]", "aborted-voice-retry-text", `id=${voice.id}`]);
    const syncSec = f.p(1).match(/<kulo_conversation_sync>[\s\S]*?<\/kulo_conversation_sync>/)?.[0] ??
      "";
    eq([syncSec.includes("[KULO_TURN_ABORTED]"),
      syncSec.includes("aborted-voice-retry-text")], [true, false]);

    await f.ask("hey bro", "followup-ok");
    noSub(f.p(2), ["[KULO_TURN_ABORTED]"]);
    expect(f.acp.seenSystemPromptAppends[0]).toContain("isolated_brain");

    const beforeEmpty = (await f.mbSession(afterAb.conversationId))?.syncedThroughEntryId;
    await f.send("empty");
    mo((await f.waitF("Antigravity")).live,
      { busy: false, runFailure: { reason: "main_brain" } });
    // A failed in-flight native session cannot be reused. The prior delivery
    // watermark survives independently and must not advance on empty output.
    const afterEmpty = await f.hub.harness.snapshot(MainBrainStateDoc, ctx);
    expect(afterEmpty?.sessions[String(afterAb.conversationId)]).toBeUndefined();
    expect(beforeEmpty).toBeGreaterThan(0);
    is(afterEmpty?.watermarks?.[String(afterAb.conversationId)]?.syncedThroughEntryId, beforeEmpty);

    let commitRejects = 0;
    const origConv = f.hub.harness.conversation.bind(f.hub.harness);
    const convSpy = vi.spyOn(f.hub.harness, "conversation").mockImplementation(async (id,
      c) => {
      const conv = await origConv(id, c);
      if (!conv)
        return conv;
      const originalAdmit = conv.admit.bind(conv);
      vi.spyOn(conv, "admit").mockImplementation(async (tx, data) => {
        if (data.type === "write" && data.entry?.kind === AssistantEntry.kind) {
          commitRejects++;
          throw new Error("simulated commit storage failure");
        }
        return originalAdmit(tx, data);
      });
      return conv;});
    await f.send("commit-err");
    const commitFail = await f.waitV((v) => !v.live.busy && commitRejects > 0 &&
      Boolean(v.live.runFailure));
    convSpy.mockRestore();
    eq([commitRejects, f.api()], [1, 0]);
    mo(commitFail.live, { busy: false, runFailure: { reason: "main_brain" } });
    expect(commitFail.runCursor?.phase).toBe("failed");

    const t2 = await f.hub.createTopic("t2", ctx);
    const pBase = f.acp.seenPrompts.length;
    await f.send("",
      { topicId: t2.id, attachments: [f.asset("aborted-once.wav", "audio/wav", WAV_0,
      "aborted-once-voice-secret")], source: IPH });
    await s1.promise;
    await f.hub.abortForegroundTurn(t2.id, ctx, undefined, undefined, IPH);
    await f.send("hey bro", { topicId: t2.id, source: MBP });
    await s2.promise;
    const steerLog = f.asset("steer.txt", "text/plain", Buffer.from("STEER_FILE_CONTENT_MARKER=42"));
    await f.ask("", "saw-steered-log",
      { topicId: t2.id, attachments: [steerLog], source: MBP });

    hasAll(f.p(pBase + 1), ["[KULO_TURN_ABORTED]", "iPhone", "hey bro"]);
    noSub(f.p(pBase + 1), ["aborted-once-voice-secret"]);
    hasAll(f.p(pBase + 2),
      ["<kulo_attachments>", `id=${steerLog.id}`, "STEER_FILE_CONTENT_MARKER=42"]);
    eq([f.p(pBase + 2).includes("(请查看附件)"), f.api()], [false, 0]);});

  it("falls back with 0 paid API calls and handles 5 main_brain* reasons (W1.2)",
    async () => {
    const f = await createMbFx({ antigravityOnline: false,
      onAcpTurn: () => { throw new Error("unreached"); } });
    await f.send("weather?");
    mo((await f.waitF()).live.runFailure, { reason: "main_brain_offline",
      detail: expect.stringContaining("Antigravity") });
    is(f.api(), 0);

    vi.spyOn(f.hub.ambientModel, "status").mockResolvedValue({ mode: "local-managed",
      engine: "omlx", modelId: "qwen3-4b", running: true, revision: 1 });
    const localSpy = vi.spyOn(f.hub.ambientModel,
      "completeDedicatedBackgroundJson").mockResolvedValue("offline-no-paid-api");
    await f.send("retry");
    const localV = await f.waitF("offline-no-paid-api");
    eq([localSpy.mock.calls.length, localSpy.mock.calls[0]?.[0]?.localOnly, f.api(),
      localV.live.runFailure?.reason, localV.messages.some((m) => m.role === "system_note" &&
        m.text.includes("offline-no-paid-api"))], [1, true, 0, "main_brain_offline", false]);

    const longDetail = "Antigravity quota exhausted; Kulo kept paid key sk-secret1234567890abcdef unused so your balance stays safe. " +
      "Available alternatives: Mac Studio; Codex (Local Mac); openai/gpt-5.4. Wait for refresh or switch in Settings -> Models.";
    for (const [reason, kind, retryable] of [["main_brain_quota", "quota", true],
        ["main_brain_offline", "gateway_unavailable", true],
      ["main_brain_auth", "auth", true], ["main_brain_isolation", "forbidden", false],
        ["main_brain", "unknown", true],] as const) {
      const desc = describeKuloError({ reason, detail: longDetail });
      expect(desc, reason).toMatchObject({ kind, retryable, suggestModelSettings: true });
      eq([desc.rawDetail, desc.hint.length > 180, desc.hint.includes("Settings -> Models"),
        desc.hint.includes("sk-secret1234567890abcdef")], [undefined, true, true, false]);}

    const withRaw = describeKuloError({ reason: "main_brain_offline",
      detail: "Antigravity is offline.", rawMessage: "ECONNREFUSED Bearer tok_secret9876543210" });
    eq([withRaw.rawDetail?.includes("ECONNREFUSED"), withRaw.rawDetail?.includes("tok_secret9876543210"),
      withRaw.rawDetail?.includes("main_brain_offline")], [true, false, false]);
    hasAll(fixedMainBrainFallbackMessage("quota_exhausted",
      "Configured API provider: openai/gpt-5", "en"), ["subscription quota is temporarily exhausted",
        "did not automatically switch to your paid API",
        "Available alternatives: Configured API provider: openai/gpt-5.",]);
    expect(fixedMainBrainFallbackMessage("isolation_failed", undefined, "zh")).toContain("未通过隔离校验");

    const localComplete = vi.fn().mockResolvedValue("Antigravity offline, no paid API spent.");
    const enLocal = await generateMainBrainFallback({
      error: new Error("no_online_antigravity"), userMessage: "Check weather", language: "en-US",
      alternatives: { otherOnlineAntigravityDevices: ["Mac Studio"],
        otherExternalClients: ["Codex (Local Mac)"], apiProviderLabel: "openai/gpt-5" },
          ambientModel: {
        status: async () => ({ mode: "local-managed", engine: "omlx",
        modelId: "qwen3-4b", running: true, revision: 1 }),
          completeDedicatedBackgroundJson: localComplete },});
    mo(enLocal, { reason: "main_brain_offline", usedLocalModel: true });
    mo(localComplete.mock.calls[0]?.[0], { localOnly: true,
      systemPrompt: expect.stringContaining("plain English text only"),
      userContent: expect.stringContaining("Other online Antigravity devices: Mac Studio") });});

  it("syncs API->ACP history (C4) and preserves mid-turn wakes under 24k cap (P1-3/P1-4)",
    async () => {
    const [t2Active, t2Started] = [def(), def()];
    let acpTurns = 0;
    const f = await createMbFx({enableMainBrain: false, onAcpTurn: async (turn) => {
      acpTurns += 1;
        if (acpTurns === 1) {
          turn.emitText("code-polaris-seen");} else
          if (acpTurns === 2) {
          t2Started.resolve();
          await t2Active.promise;
          turn.emitText("TURN1_OWN_ACP_REPLY_MARKER");} else {
            turn.emitText("health-wake-ack");}
        turn.finish("end_turn");},});
    await f.ask("api-turn: polaris", "got-polaris", { source: MBP });

    const voice = f.asset("api-voice.wav", "audio/wav", WAV_0, "review-meeting-10am");
    await f.send("", { attachments: [voice], source: IPH });
    await f.waitV((v) => v.messages.filter((m) => m.role === "assistant").length >= 2 &&
      !v.live.busy);
    is(f.api(), 2);

    await enableMb(f.hub);
    const configured = f.hub.getSettingsView().blocks.model.value.mainBrain!;
    await f.hub.patchTopic("root", {
      assistant: { mainBrain: { ...configured, clientId: "antigravity:local" }, defaultModel: "", thinkingLevel: configured.thinkingLevel },
      expectedConversationId: 1, expectedAssistantRevision: 0,
    }, ctx);
    await f.ask("recap?", "code-polaris-seen", { source: IPH });
    is(f.api(), 2);
    expect(f.p(0)).toMatch(/\[用户\] \[\d{4}-\d{2}-\d{2} \d{2}:\d{2} \((?:Sun|Mon|Tue|Wed|Thu|Fri|Sat), [+-]\d{2}:\d{2}\) \| Macbook·电脑\] api-turn: polaris/);
    hasAll(f.p(0), ["<kulo_conversation_sync>", "got-polaris", "| iPhone·手机]",
      "review-meeting-10am", `id=${voice.id}`]);

    await f.send("turn-1");
    await t2Started.promise;
    const rootConv = (await f.hub.harness.conversation(1 as ConversationId, ctx))!;
    const writeWake = (requestId: string, text: string,
      extra: Record<string, unknown> = {}) =>
      f.hub.harness.commit(async (tx) => {await rootConv.admit(tx,
        {type: "write", requestId,
          entry: buildContextOnlyWriteEntry(text, CoordinatorEventEntry.kind,
            { eventKind: "assistant_proactive_wake", createdAt: Date.now(),
              ...extra }),});}, ctx);
    await writeWake("kulo:old-bulky-wake", `OLD_BULKY_MARKER_${"X".repeat(20_000)}`);
    await writeWake("kulo:mid-turn-health-wake", "NEWEST_HEALTH_WAKE: 118 bpm",
      { privateContext: true });

    t2Active.resolve();
    await f.waitR("TURN1_OWN_ACP_REPLY_MARKER");
    await f.ask("alerts?", "health-wake-ack");
    eq([f.api(), f.p(2).includes("NEWEST_HEALTH_WAKE: 118 bpm"),
      f.p(2).includes("TURN1_OWN_ACP_REPLY_MARKER")], [2, true, false]);
    const entries = (await rootConv.entries({ order: "ascending" }, 50, undefined,
      ctx)).items;
    const reply = entries.find((e) => AssistantEntry.is(e) &&
      JSON.stringify(e.model).includes("health-wake-ack"));
    is((reply?.data as JsonObject | undefined)?.privateHealth, true);});

  it("resolves only an authorized explicit image reply from another device, without turning it into a new upload", async () => {
    let i = 0;
    const f = await createMbFx({ enableLocalEnv: true, onAcpTurn(turn) {
      turn.emitText(`ack-${++i}`);
      turn.finish("end_turn");
    } });
    const second = f.asset("second.png", "image/png", PNG);
    const first = await f.ask("第二个方案", "ack-1", { attachments: [second], source: MBP });
    const msg = first.messages.find(m => m.role === "user" && m.text === "第二个方案")!;
    const replyTo = { messageId: msg.id, role: "user" as const, text: "second.png\n\n第二个方案" };
    const images = (n: number) => f.acp.seenPromptBlocks[n]!.filter(b => b.type === "image");
    const later = await f.ask("这个改成蓝色，只分析", "ack-2", { source: IPH, replyTo });
    expect(images(1)).toMatchObject([{ mimeType: "image/png", data: PNG.toString("base64") }]);
    expect(later.messages.find(m => m.text === "这个改成蓝色，只分析")?.attachments ?? []).toEqual([]);
    hasAll(f.p(1), [`#${msg.id}`, "只分析", "引用材料", "second.png"]);
    noSub(f.p(1), [f.hub.uploads.dir]);
    await f.ask("不相关", "ack-3", { source: IPH });
    await f.ask("再看", "ack-4", { source: IPH, replyTo: { ...replyTo, text: "其他文字" } });
    await f.hub.personality.addForgottenTerm("第二个方案", "user requests removal");
    await f.ask("再看", "ack-5", { source: IPH, replyTo });
    expect([images(2), images(3), images(4)]).toEqual([[], [], []]);
  });

  it("forwards attachments & replyTo without disk paths (P1-5) and blocks forgotten terms (P1-2)",
    async () => {
    let blockedRetain: Record<string, unknown> | undefined;
    const f = await createMbFx({enableLocalEnv: true,
          onAcpTurn: async (turn) => {
        if (turn.promptText.includes("taboo-alpha")) {
          blockedRetain = (await turnMcp(turn, 9, "kulo_memory",
            { action: "retain", content: "remember taboo-alpha" })).body;
          turn.emitText("retain-tried");} else {
          turn.emitText(turn.promptText.includes("voice-ctx-check") ? "heard-voice" : "saw-atts");}
        turn.finish("end_turn");},});
    const voice = f.asset("watch-voice-test.wav", "audio/wav", WAV_0, "voice-ctx-check", 10.4);
    const afterVoice = await f.ask("", "heard-voice",
      { attachments: [voice], source: IPH });
    hasAll(f.p(0),
      ["| iPhone·手机]", "<kulo_attachments>", `id=${voice.id}`,
      "[语音消息]", "<audio_transcript", "voice-ctx-check"]);
    noSub(f.p(0), ["(请查看附件)", f.hub.uploads.dir]);

    const textAsset = f.asset("error.log", "text/plain",
      Buffer.from("ERROR 502\nOPENAI_API_KEY=sk-proj-secret1234567890abcdef\n"));
    const pdfAsset = f.asset("report.pdf", "application/pdf", Buffer.from("%PDF-1.4\n"));
    const smallImg = f.asset("ok.png", "image/png", PNG);
    const bigImg = f.asset("huge.png", "image/png",
      Buffer.concat([PNG, Buffer.alloc(3 * 1024 * 1024 + 1024)]));
    const prevAsst = afterVoice.messages.find((m) => m.role === "assistant")!;

    await f.ask("check-atts", "saw-atts",
      {attachments: [textAsset, pdfAsset, smallImg, bigImg],
      replyTo: { messageId: prevAsst.id, role: "assistant", text: prevAsst.text },
        source: MBP,});
    hasAll(f.p(1), [`【回复消息：assistant #${prevAsst.id}】`, "> heard-voice",
      `<file_content id="${textAsset.id}" name="error.log">`, "ERROR 502",
        `id=${pdfAsset.id}`,
      "kulo_dispatch", `[图片 · 已附带视觉输入] id=${smallImg.id}`,
        "[图片 · 未内联视觉输入（单张图片超过 3 MiB 内联上限）", `id=${bigImg.id}`,]);
    noSub(f.p(1), ["sk-proj-secret1234567890abcdef", f.hub.uploads.dir]);
    mo(f.acp.seenPromptBlocks[1]!.filter((b) => b.type === "image"),
      [{ mimeType: "image/png", data: PNG.toString("base64") }]);

    await f.hub.personality.addForgottenTerm("taboo-alpha", "user requested forget");
    await f.ask("save taboo-alpha", "retain-tried");
    hasAll(mcpTxt(blockedRetain), ["拒绝写入已遗忘的内容"]);
    is(f.api(), 0);});

  it("steers active turns with originTurn and avoids busy bounce on race", async () => {
    const turn1Started = def();
    const origTurns: Array<{ conversationId: number; inputEntryIds: number[] }> = [];
    let steerBody: Record<string, unknown> | undefined;

    const f = await createMbFx({onAcpTurn: async (turn) => {
        // The result relay quotes both original messages. Handle it before matching their text.
        const input = currentPrompt(turn.promptText);
        if (input.includes("[KULO_WORKER_RELAY]")) {
          turn.emitText("[COORDINATOR_OK]");
          turn.finish("end_turn");
          return;
        }
        if (!turn.isSteer && input.includes("q-color")) {
          turn.emitText("indigo.");
          turn1Started.resolve();
          return;}
        if (turn.isSteer && turn.promptText.includes("steer-1+1")) {
          steerBody = (await turnMcp(turn, 77, "kulo_dispatch",
            { goal: "check-log", target_device: "local",
              read_only: true })).body;
          turn.emitText("\n\nans=2 dispatched.");} else {
            turn.emitText("turn3-ok");}
        turn.finish("end_turn");},});
    const origDisp = DispSvc.TicketDispatchService.prototype.dispatchTicketForModel;
    vi.spyOn(DispSvc.TicketDispatchService.prototype,
      "dispatchTicketForModel").mockImplementation(function (this, params, c) {
      params.originTurn && origTurns.push(structuredClone(params.originTurn));
      return origDisp.call(this, params, c);});

    const macSrc = { deviceId: "device-macbook", name: "Macbook",
      kind: "computer" as const };
    await f.send("q-color", { source: macSrc });
    await turn1Started.promise;
    const view = await f.ask("steer-1+1", "ans=2", { source: macSrc });
    eq(view.messages.map((m) => m.role), ["user", "user", "assistant"]);
    hasAll(view.messages[2]!.text, ["indigo.", "ans=2"]);
    expect((steerBody?.result as
      { isError?: boolean } | undefined)?.isError).not.toBe(true);
    const [u1Id, u2Id] = [view.messages[0]!.id, view.messages[1]!.id];
    eq([origTurns.length, origTurns[0]?.inputEntryIds], [1, expect.arrayContaining([u1Id, u2Id])]);
    expect((await f.mbSession(view.conversationId))?.syncedThroughEntryId).toBeGreaterThanOrEqual(u2Id);
    eq([TS_RE.test(f.p(0)), f.p(0).includes("| Macbook·电脑]"),
      TS_RE.test(f.p(1))], [true, true, true]);

    await f.ask("q-cache", "turn3-ok", { source: IPH });
    const cacheP = f.acp.seenPrompts.find((p) => p.includes("q-cache"))!;
    const [a0, a1] = f.acp.seenSystemPromptAppends;
    eq([TS_RE.test(cacheP), cacheP.includes("| iPhone·手机]"), currentPrompt(cacheP).includes("steer-1+1"),
        Boolean(a0 && a1 && a0 === a1), f.api(),
    ], [true, true, false, true, 0]);

    const [race1, race1Started] = [def(), def()];
    let raceTurns = 0;
    const steerFrames: Array<{ busy: boolean }> = [];
    const fxR = await createMbFx({rejectSteer: true, onAcpTurn: async (turn) => {
      raceTurns += 1;
      turn.emitUpdate({ sessionUpdate: "token_usage", usage: { totalTokens: 70 * raceTurns } });
        if (raceTurns === 1) {
          race1Started.resolve();
          await race1.promise;
          turn.emitText("ans-1.");} else {
            turn.emitText("ans-2.");}
        turn.finish("end_turn");},});
    regC(fxR.hub.subscribe({ onTopicView: (_tid, _msgs,
      live) => steerFrames.push({ busy: live.busy }) }));

    await fxR.send("m1");
    await race1Started.promise;
    await fxR.send("m2");
    await sleep(40);
    race1.resolve();

    const raceView = await fxR.waitR("ans-2.");
    eq(raceView.messages.map((m) => m.role), ["user", "user", "assistant"]);
    hasAll(raceView.messages[2]!.text, ["ans-1.", "ans-2."]);
    const raceConv = (await fxR.hub.harness.conversation(raceView.conversationId as ConversationId, ctx))!;
    const reply = (await asc(raceConv)).find(e => AssistantEntry.is(e));
    expect(reply?.model?.[0]).toMatchObject({ usage: { totalTokens: 210 } });
    expect(reply?.data).toMatchObject({ usageClientId: "antigravity:local", usageClientLabel: "Antigravity @ Local · Local Mac" });
    expect(reply?.data).not.toHaveProperty("usageAccountRef");
    is(fxR.api(), 0);
    const tail = steerFrames.slice(steerFrames.findIndex((x) => x.busy)).map((x) => x.busy);
    const firstIdle = tail.indexOf(false);
    eq([firstIdle >= 0, tail.slice(firstIdle).includes(true)], [true, false]);});

  it("W1.4 & W4.1: titles topics locally with 0 cloud spend & cache-stable prompts",
    async () => {
    let loopbackHits = 0;
    const mockLocal = await createMockHttpServer({"GET /v1/models": { data: [{ id: "qwen3-4b-local" }] },
      "POST /v1/chat/completions": () => ((loopbackHits += 1), { choices: [{ message: { content: '{"title":"router-dns"}' } }] }),
    });
    const f = await createMbFx({ onAcpTurn: (t) => (t.emitText("check-net"), t.finish("end_turn")) });
    const waitTitle = (tid: string, status: string) =>
      wf(async () => ((await f.st())?.topicTitles?.[tid]?.status === status ? true : undefined));
    const runTopic = async (msg: string, cfg?: unknown) => {
      if (cfg) {
        await editDoc(f.hub, AssistantDoc, (d) => {
          d.backgroundModel = cfg; });}
      const t = await f.hub.createTopic(undefined, ctx);
      await f.send(msg, { topicId: t.id });
      return t;};

    const tAuto = await runTopic("logrotate-issue");
    await waitTitle(tAuto.id, "cancelled");
    is(f.api(), 0);

    const tCloud = await runTopic("firewall-port",
      { mode: "kulo-provider", providerId: "openai", modelId: "hub-model", revision: 1 });
    is(await f.hub.ambientModel.completeDedicatedBackgroundJson({
      systemPrompt: "title", userContent: "test", localOnly: true }), undefined);
    await waitTitle(tCloud.id, "cancelled");
    const cloudJob = (await f.st())?.topicTitles?.[tCloud.id];
    eq([(await f.hub.listTopics(ctx)).find((t) => t.id === tCloud.id)?.title,
      cloudJob?.localOnly, cloudJob?.conversationId], ["firewall-port", true, undefined]);

    await editDoc(f.hub, AssistantDoc, (d) => {
      d.backgroundModel = { mode: "local-managed", engine: "omlx",
        modelId: "qwen3-4b-local", port: mockLocal.port, revision: 2 };});
    await f.hub.ambientModel.start();
    const tLocal = await runTopic("home-router-dns");
    await wf(async () => ((await f.hub.listTopics(ctx)).find((t) => t.id === tLocal.id)?.title === "router-dns" ? true : undefined));
    eq([loopbackHits, f.api()], [1, 0]);
    mo((await f.st())?.topicTitles?.[tLocal.id], { status: "done", localOnly: true });

    const envs = [makeEnvDescriptor({ id: "device-mbp", name: "Macbook",
      kind: "remote", platform: "darwin", arch: "arm64", rootDir: "/tmp/mbp" })];
    const clients = Object.fromEntries([["codex:device-mbp", { kind: "codex" }],
        ["antigravity:device-mbp", { kind: "antigravity" }],
      ["acp:device-mbp:custom", { kind: "acp", label: "My Custom ACP" }],
        ["acp:device-mbp:ref", { kind: "acp", agentRef: "my-acp-ref" }],].map(([id,
          x]) => [id,
      { id, envId: "device-mbp", models: [], updatedAt: 1, verifiedAt: 1,
      ...x }])) as Record<string, ExternalClientConnection>;
    const appA = buildMainBrainSystemPromptAppend({ agentName: "Kulo",
      nowMs: Date.UTC(2026, 0, 1, 8), sourceDeviceId: "device-mbp", envs, externalClients: clients });
    const appB = buildMainBrainSystemPromptAppend({ agentName: "Kulo",
      nowMs: Date.UTC(2026, 11, 5, 23, 59, 59), sourceDeviceId: "device-iphone", envs,
      externalClients: clients });
    eq([appA === appB, appA.includes("- 当前本地时间："), appA.includes("- 当前发消息设备："),
      appA.includes("undefined")], [true, false, false, false]);
    noSub(appA, ["agent=<id>", "codex:device-mbp", "antigravity:device-mbp", "My Custom ACP", "my-acp-ref"]);
    expect(appA).toContain('kulo_tasks(action="environment")');
    expect(formatMainBrainUserPrompt("check-desk",
      { receivedAt: Date.UTC(2026, 11, 4, 16, 56, 11), sourceDeviceId: "device-mbp",
        envs })).toMatch(
      /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2} \((?:Sun|Mon|Tue|Wed|Thu|Fri|Sat), [+-]\d{2}:\d{2}\) \| Macbook\]\ncheck-desk$/,
    );
    expect(formatMainBrainUserPrompt("id-fallback",
      { receivedAt: Date.UTC(2026, 11, 4, 16, 56, 11), sourceDeviceId: "device-unknown",
        envs })).toMatch(
      /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2} \((?:Sun|Mon|Tue|Wed|Thu|Fri|Sat), [+-]\d{2}:\d{2}\) \| device-unknown\]\nid-fallback$/,
    );

    const longWhen = "Use this specialist agent whenever you need deep repository-wide refactoring, multi-file migrations, or automated test diagnostics across monorepo packages.";
    const projects: ProjectView[] = [{id: "proj-moco", name: "Kulo Monorepo",
      deviceId: "device-mbp", workspaceDir: "/Users/owner/work/kulo-monorepo",
      directoryId: "dir-1", revision: 1, grantRevision: 1, notes: "", createdAt: 1,
        updatedAt: 1, availability: "ready", deviceName: "Macbook",}];
    const roles: Record<string, RolePreset> = {codex: { id: "codex",
      label: "Codex Worker", whenToUse: longWhen, prompt: "Work carefully.", enabled: true, readOnly: true,
        external: { kind: "codex", envId: "device-mbp", verifiedAt: 1 } },};
    const enPrompt = buildMainBrainSystemPromptAppend({agentName: "Kulo", language: "en",
      projects,
        roles: { ...roles, scout: { ...defaultRolePresets("zh-CN").scout!, external: { kind: "codex", envId: "device-mbp", verifiedAt: 1 } } },
          identityDocuments: [{ file: "SOUL.md",
        text: "Always stay calm; never leak sk-identitysecret1234567890." }],
      redact: (text) => text.replace(/custom-vault-secret/g, "[REDACTED]"),});
    hasAll(enPrompt, ["# Dynamic Runtime Context (Kulo)", "Default to English", "isolated_brain",
      "Kulo Monorepo(proj-moco@device-mbp)", 'kulo_tasks(action="environment")']);
    noSub(enPrompt, ["Scout (id=scout,", longWhen]);
    eq([enPrompt.includes("侦察"), enPrompt.includes("sk-identitysecret1234567890"),
      enPrompt.length < 32_000], [false, false, true]);

    const zhPrompt = buildMainBrainSystemPromptAppend({ agentName: "Kulo", language: "zh",
      projects, roles });
    hasAll(zhPrompt, ["# 动态运行上下文（Kulo）", "默认使用中文", "跟随用户语言", "Kulo Monorepo(proj-moco@device-mbp)",
      "isolated_brain", 'kulo_tasks(action="environment")']);
    eq([zhPrompt.length < 32_000], [true]);});

  it("wakes ACP main brain on retried/completed worker relay with 0 paid API calls and respects pausedChats", async () => {
    const relayPrompts: string[] = [];
    let failRelayOnce = false;
    const f = await createMbFx({
      onAcpTurn: async (turn) => {
        if (turn.promptText.includes("[KULO_WORKER_RELAY]")) {
          relayPrompts.push(turn.promptText);
          if (failRelayOnce) {
            failRelayOnce = false;
            turn.finish("end_turn");
            return;
          }
          const relayBody = turn.promptText.slice(turn.promptText.lastIndexOf("[KULO_WORKER_RELAY]"));
          turn.emitText(relayBody.includes("log-ok") ? "后台巡检已完成：log-ok" : "后台任务失败已同步");
        } else {
          turn.emitText("收到");
        }
        turn.finish("end_turn");
      },
    });
    const topic = await f.hub.createTopic("飞书工作", ctx);
    const ticket = await f.hub.dispatchTicket({
      commandId: "cmd-acp-relay-1", title: "工作日巡检-周一09:30", goal: "检查巡检结果", scope: "read only",
      memberId: f.member.id, workspaceMode: "read_only", envId: "local", originConversationId: topic.conversationId,
    }, ctx);
    await wf(async () => ((await f.st())?.tickets[ticket.id]?.status === "ready" ? true : undefined), 8_000);
    const delivered = await f.waitR("后台巡检已完成：log-ok", topic.id);
    eq([f.api(), relayPrompts.length, delivered.messages.some((m) => m.role === "assistant" && m.text.includes("log-ok"))], [0, 1, true]);
    hasAll(relayPrompts[0]!, ["[KULO_WORKER_RELAY]", "工作日巡检-周一09:30", "log-ok"]);

    // Retry a previously failed ticket after switching model/recovery -> must also wake ACP main brain and deliver
    await editDoc(f.hub, KuloStateDoc, (st) => {
      const live = st.tickets[ticket.id]!;
      live.status = "failed";
      live.latestReport = { state: "failed", summary: "no credits", at: Date.now() };
    });
    await rejC(f.hub.retryTicket(ticket.id, ctx, "cmd-acp-retry-stale"), "ticket_scope_denied", 403);
    await editDoc(f.hub, KuloStateDoc, (st) => {
      const live = st.tickets[ticket.id]!;
      live.finalRelay!.key = workerRelayKey(live);
    });
    failRelayOnce = true;
    await f.hub.retryTicket(ticket.id, ctx, "cmd-acp-retry-1");
    await wf(async () => ((await f.st())?.tickets[ticket.id]?.status === "ready" ? true : undefined), 8_000);
    await f.waitV((v) => !v.live.busy && Boolean(v.live.runFailure), topic.id);
    // Retrying the failed ACP relay turn in chat should replay the unanswered worker relay
    eq(await f.hub.retryTurn(topic.id, "req-retry-relay-1", ctx), { retried: true });
    await f.waitV((v) => v.messages.filter((m) => m.role === "assistant" && m.text.includes("log-ok")).length >= 2 && !v.live.busy, topic.id);
    is(f.api(), 0);

    // Paused chat must NOT wake ACP main brain on worker relay
    const pausedTopic = await f.hub.createTopic("已暂停话题", ctx);
    await f.hub.abortForegroundTurn(pausedTopic.id, ctx);
    const relaysBefore = relayPrompts.length;
    const pausedTicket = await f.hub.dispatchTicket({
      commandId: "cmd-acp-relay-paused", title: "暂停测试任务", goal: "检查", scope: "read only",
      memberId: f.member.id, workspaceMode: "read_only", envId: "local", originConversationId: pausedTopic.conversationId,
    }, ctx);
    await wf(async () => ((await f.st())?.tickets[pausedTicket.id]?.status === "ready" ? true : undefined), 8_000);
    await sleep(120);
    eq([relayPrompts.length, f.api(), (await f.vw(pausedTopic.id)).messages.filter((m) => m.role === "assistant").length], [relaysBefore, 0, 0]);

    // Exhausted failure recovery must also wake ACP main brain to inform the user (0 paid API calls)
    const expTopic = await f.hub.createTopic("失败通知话题", ctx);
    const startedAt = Date.now() - 600_000;
    const workerConv = await f.hub.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
    await editDoc(f.hub, KuloStateDoc, (st) => {
      st.tickets["T-9001"] = {
        id: "T-9001", commandId: "cmd-exp-1", title: "过期失败任务", goal: "g", scope: "s", role: "scout",
        status: "failed", envId: "local", workspaceDir: "/tmp", workerConversationId: Number(workerConv.id),
        runEpoch: 1, createdAt: startedAt, updatedAt: startedAt, accumulatedRunningMs: 500,
        originTopicId: expTopic.id, originConversationId: expTopic.conversationId,
        latestReport: { state: "failed", summary: "upstream timeout", at: startedAt + 1000 },
        recovery: { state: "recovering", attempts: 2, startedAt, deadlineAt: Date.now() - 1000, rootTicketId: "T-9001" },
      };
    });
    await (f.hub as unknown as { _rt: { failureRecovery: { review: (id: string, at: number, c: typeof ctx) => Promise<unknown> } } })
      ._rt.failureRecovery.review("T-9001", startedAt, ctx);
    await f.waitR("后台任务失败已同步", expTopic.id);
    is(f.api(), 0);
  });

  it("wakes ACP main brain on external permissions, falls back to user card on non-decision, supports kulo_messages/kulo_schedule cron & fixes local routing", async () => {
    // 1) Cron parser & cadence guard + next run computation (workday 09:30-11:30 / 13:30-17:30)
    is(parseMainCheckinCronExpr("* * * * *"), null);
    is(parseMainCheckinCronExpr("*/5 * * * *"), null);
    expect(parseMainCheckinCronExpr("0,30 9-11,13-17 * * 1-5")).not.toBeNull();
    eq(parseMainCheckinCronExpr("0,30 9-11,13-17 * * MON-FRI")?.daysOfWeek, [1, 2, 3, 4, 5]);
    const mon0930 = Date.parse("2026-12-07T09:30:00+08:00");
    is(
      computeNextMainCheckinRunAt({ kind: "cron", expr: "0,30 9-11,13-17 * * 1-5", timezone: "Asia/Shanghai" }, mon0930),
      Date.parse("2026-12-07T10:00:00+08:00"),
    );
    const fri1730 = Date.parse("2026-12-11T17:30:00+08:00");
    is(
      computeNextMainCheckinRunAt({ kind: "cron", expr: "30 9,13 * * 1-5", timezone: "Asia/Shanghai" }, fri1730),
      Date.parse("2026-12-14T09:30:00+08:00"),
    );

    // 2) "本机" in model-written goal/scope must NOT falsely trigger sender-local override when user did not say "本机"
    is(detectSenderLocalSignals({ userMessage: "帮我补查一下飞书", goal: "在 MacMini 本机检查 lark-cli", scope: "MacMini 本机只读" }), false);
    is(detectSenderLocalSignals({ userMessage: "检查本机日志", goal: "检查日志", scope: "只读" }), true);

    // 3) End-to-end ACP Hub: permission wakeup + silent decide, permission fallback to UI card, kulo_messages & kulo_schedule
    const permPrompts: string[] = [];
    let permMode: "auto_approve" | "ignore_for_fallback" = "auto_approve";
    const responded: Array<{ runId: string; permissionId: string; choiceId: string }> = [];
    const extStates = new Map<string, Pick<ExternalAgentRun, "taskId" | "runEpoch" | "kind" | "confirmedModelId"> & { answered: boolean; permId: string }>();
    let dispatchReceipt: string | undefined;
    let messagesRes: unknown;
    let scheduleRes: unknown;
    let respondedWhenCardTurnStarted = -1;
    const f = await createMbFx({
      onAcpTurn: async (turn) => {
        // A fresh session can carry older user requests in its history.
        if (turn.promptText.includes("升级后刷新测试")) {
          turn.emitText("新的会话已启动");
          turn.finish("end_turn");
          return;
        }
        if (turn.promptText.includes("kulo.ui.action")) {
          respondedWhenCardTurnStarted = responded.length;
        }
        if (turn.promptText.includes("[KULO_EXTERNAL_PERMISSION]")) {
          permPrompts.push(turn.promptText);
          const tid = /(T-\d{4})/.exec(turn.promptText)?.[1] ?? "";
          const pid = /permission_id="([^"]+)"/.exec(turn.promptText)?.[1] ?? "";
          if (permMode === "auto_approve" && tid && pid) {
            await turnMcp(turn, 101, "kulo_tasks", {
              action: "approve_permission", task_id: tid, permission_id: pid, run_epoch: 1,
              mode: "decide", choice_id: "allow_once",
            });
            turn.emitText("[COORDINATOR_OK]");
          } else {
            turn.emitText("看到了权限提示，但暂不处理");
          }
          turn.finish("end_turn");
          return;
        }
        if (turn.promptText.includes("[KULO_WORKER_RELAY]")) {
          turn.emitText("巡检完成：已拿到结果");
          turn.finish("end_turn");
          return;
        }
        if (currentPrompt(turn.promptText).includes("配置巡检和查消息")) {
          messagesRes = JSON.parse(mcpTxt((await turnMcp(turn, 201, "kulo_messages", { action: "digests", hours: 12 })).body));
          scheduleRes = JSON.parse(mcpTxt((await turnMcp(turn, 202, "kulo_schedule", {
            action: "checkin_create", title: "工作日巡检", instruction: "检查飞书和邮件摘要",
            schedule_kind: "cron", cron_expr: "0,30 9-11,13-17 * * MON-FRI",
          })).body));
          turn.emitText("已接好消息直读和周期巡检");
          turn.finish("end_turn");
          return;
        }
        if (turn.promptText.includes("补查飞书")) {
          const disp = await turnMcp(turn, 203, "kulo_dispatch", {
            goal: "在 MacMini 本机检查 lark-cli 环境", scope: "MacMini 本机只读",
            target_device: "local", read_only: true,
          });
          dispatchReceipt = mcpTxt(disp.body);
          turn.emitText(`已派单：${dispatchReceipt.includes('"id":"T-') ? "ok" : "err"}`);
          turn.finish("end_turn");
          return;
        }
        turn.emitText("好的");
        turn.finish("end_turn");
      },
    });
    const prevMock = vi.spyOn(f.hub.envManager, "requestExternalAgent").getMockImplementation()!;
    vi.spyOn(f.hub.envManager, "requestExternalAgent").mockImplementation(async (envId, r, sig) => {
      if (r.operation === "run" && !r.mainBrain) {
        const permId = `perm-${extStates.size + 1}`;
        extStates.set(r.requestId, { taskId: r.taskId, runEpoch: r.runEpoch, kind: r.binding.kind, confirmedModelId: r.modelId, answered: false, permId });
        return {
          type: "run",
          run: {
            id: r.requestId, taskId: r.taskId, runEpoch: r.runEpoch, kind: r.binding.kind, confirmedModelId: r.modelId,
            state: "running", text: "", events: [], permissions: [], nextSequence: 1, quiescent: false,
          },
        };
      }
      if (r.operation === "inspect" && !r.runId.startsWith("mb-")) {
        const s = extStates.get(r.runId);
        if (s) {
          return {
            type: "run",
            run: {
              id: r.runId, taskId: s.taskId, runEpoch: s.runEpoch, kind: s.kind, confirmedModelId: s.confirmedModelId,
              state: s.answered ? "completed" : "waiting",
              phase: s.answered ? "responding" : "waiting_permission",
              text: s.answered ? "lark-cli ok" : "",
              events: [],
              permissions: s.answered ? [] : [{
                id: s.permId, title: "Run read-only lark-cli check",
                choices: [{ id: "allow_once", label: "允许本次" }, { id: "deny", label: "拒绝" }],
              }],
              nextSequence: s.answered ? 3 : 2,
              quiescent: s.answered,
            },
          };
        }
      }
      if (r.operation === "respond" && !r.runId.startsWith("mb-")) {
        responded.push({ runId: r.runId, permissionId: r.permissionId, choiceId: r.choiceId });
        const s = extStates.get(r.runId);
        if (s) s.answered = true;
        return {
          type: "run",
          run: {
            id: r.runId, taskId: s?.taskId ?? "T", runEpoch: s?.runEpoch ?? 1, kind: s?.kind ?? "codex", confirmedModelId: s?.confirmedModelId,
            state: "running", text: "", events: [], permissions: [], nextSequence: 3, quiescent: false,
          },
        };
      }
      return prevMock(envId, r, sig);
    });

    // 3a) Test kulo_messages & kulo_schedule tools in ACP Main Brain
    const topic = await f.hub.createTopic("飞书工作", ctx);
    await f.ask("配置巡检和查消息", "已接好消息直读和周期巡检", { topicId: topic.id });
    mo(messagesRes, { untrustedData: true, count: 0, digests: [] });
    mo(scheduleRes, { checkin: { title: "工作日巡检", domain: "general", schedule: { kind: "cron", expr: "0,30 9-11,13-17 * * MON-FRI" } } });

    // 3b) Test "本机" in goal from Macbook sender routes cleanly to local + wakes ACP on external permission + auto-approves silently
    stubLocalEnvs(f.hub, [
      compEnv("local", "MacMini", "/tmp/local", "local", true),
      compEnv("device-mbp", "Macbook", "/tmp/mbp", "reverse-ws", true),
    ]);
    const submitted = await f.ask("补查飞书", "已派单：", { topicId: topic.id, source: MBP });
    expect(dispatchReceipt).toContain('"id":"T-');
    expect(submitted.messages.some(m => m.text.includes("已派单：ok"))).toBe(true);
    await f.waitR("巡检完成：已拿到结果", topic.id);
    eq([responded.length, responded[0]?.choiceId, f.api()], [1, "allow_once", 0]);
    hasAll(permPrompts[0]!, ['kulo_tasks(action="approve_permission"']);
    // Silent [COORDINATOR_OK] must never appear in display messages
    expect((await f.vw(topic.id)).messages.some((m) => m.text.includes("[COORDINATOR_OK]"))).toBe(false);

    // 3c) Test Host fallback: when ACP ignores permission request, Host pops confirmation card and marks awaitingUser on ticket card
    permMode = "ignore_for_fallback";
    const t2 = await f.hub.dispatchTicket({
      commandId: "cmd-perm-fallback", title: "需人工确认的外部任务", goal: "g", scope: "s",
      memberId: f.member.id, workspaceMode: "read_only", envId: "local", originConversationId: topic.conversationId,
    }, ctx);
    const card = await wf(async () => {
      const cards = await f.hub.uiCards.snapshot(topic.conversationId);
      return cards.find((c) => c.ticketId === t2.id && c.status === "ready");
    }, 8_000);
    const board = await f.hub.getBoardSnapshot(ctx);
    mo(board.tickets.find((x) => x.id === t2.id)?.pendingExternalPermission, { count: 1, awaitingUser: true });
    const allowAction = card.actions.find((a) => a.label === "允许本次")!;
    await f.hub.submitUiAction({
      cardId: card.cardId, commandId: "cmd-click-allow", revision: card.revision, actionId: allowAction.id, values: {},
    });
    await wf(async () => ((await f.st())?.tickets[t2.id]?.status === "ready" ? true : undefined), 8_000);
    await wf(async () => (respondedWhenCardTurnStarted >= 0 ? true : undefined), 8_000);
    eq([responded.length, responded[1]?.choiceId, respondedWhenCardTurnStarted, f.api()], [2, "allow_once", 2, 0]);

    // 3d) Stale v1 MainBrainSessionBinding refreshes cleanly to v2 tool surface without losing topic history
    const bindBefore = await f.mbSession(topic.conversationId);
    is(bindBefore?.toolSurfaceVersion, MAIN_BRAIN_TOOL_SURFACE_VERSION);
    await f.hub.harness.commit(async (tx) => {
      const doc = await tx.doc(MainBrainStateDoc);
      const cur = doc.sessions[String(topic.conversationId)];
      if (cur) doc.sessions[String(topic.conversationId)] = { clientId: cur.clientId, envId: cur.envId, sessionId: "stale-v1-session", syncedThroughEntryId: cur.syncedThroughEntryId };
    }, ctx);
    await f.ask("升级后刷新测试", "新的会话已启动", { topicId: topic.id });
    const bindAfter = await f.mbSession(topic.conversationId);
    expect(bindAfter?.sessionId && bindAfter.sessionId !== "stale-v1-session").toBe(true);
    is(bindAfter?.toolSurfaceVersion, MAIN_BRAIN_TOOL_SURFACE_VERSION);
  });});
