import { join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import * as P from "@kulo/protocol";
import { EXTERNAL_AGENT_NODE_CAPABILITIES, ExternalAgentService } from "../packages/env/src/external-agents.js";
import { isExternalAgentRequest, isExternalAgentResponse, isValidExternalToolRequestMessage } from "../packages/env/src/external-agent-validation.js";
import { setWireHints } from "../packages/env/src/external-agent-evidence.js";
import { startExternalAgentMcp, startMainBrainMcp } from "../packages/env/src/loopback-mcp-server.js";
import { ProjectDirectoryRegistry } from "../packages/env/src/project-directories.js";
import { buildExternalAgentRunRequest } from "../packages/hub/src/prompts/external-agent.js";
import { detectedToolHints } from "../packages/hub/src/external-client-evidence.js";
import { isLegacyCodexQuestion } from "../packages/hub/src/ticket-dispatch.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { callMcpJsonRpc, createFakeAcpPipe, createCodexHubFixture } from "./helpers/acp-harness.js";
import { registerCleanup, useTempDir, waitFor } from "./helpers/temp-env.js";
import { stubCleanHubEnv } from "./helpers/push-harness.js";

beforeEach(stubCleanHubEnv);

const mb = { mode: "main_brain", agentName: "kulo-main", conversationId: 1, turnToken: "fixture" } as const;
const agent = { kind: "antigravity", envId: "local", executable: process.execPath } as const;
const permitted = ["kulo_tasks", "kulo_dispatch"] as const;
function req() {
  return {
    operation: "run", taskId: "task-1", requestId: "req-1", runEpoch: 1, binding: agent,
    cwd: useTempDir("kulo-p4-legacy-"), prompt: "test", readOnly: true, allowSubagents: false, timeoutMs: 5000,
  } as const;
}

it("keeps the v0.2.0 tool whitelist, rejects unsupported tool arrays and never silently accepts new nested fields", () => {
  const r = req();
  const oldMain = { ...r, mainBrain: { ...mb, enabledMcpTools: permitted } };
  expect(isExternalAgentRequest(oldMain)).toBe(true);
  for (const payload of [
    { ...oldMain, mainBrain: { ...mb, opaqueNewField: "unknown" } },
    { ...oldMain, mainBrain: { ...mb, enabledMcpTools: ["missing_tool"] } },
    { ...oldMain, mainBrain: { ...mb, enabledMcpTools: ["kulo_task_report"] } },
    { ...oldMain, enabledMcpTools: ["missing_tool"] },
    { ...oldMain, binding: { ...agent, kind: "codex" } },
    { ...oldMain, modelRequirement: { modelId: "neon", version: "1", accountRef: "a".repeat(64) } },
    { ...r, undeclaredFeature: true },
    { operation: "answer", runId: "run", clarificationId: "missing", choiceId: "continue" },
    { operation: "answer", runId: "run", clarificationId: "missing", answers: [], cancel: false },
  ]) expect(isExternalAgentRequest(payload)).toBe(false);
  const request = {
    requestId: "a".repeat(32), runId: "test", taskId: "task", runEpoch: 1, allowSubagents: false, cwd: r.cwd,
    name: "kulo_tasks", args: { action: "status" }, scopeKind: "main", conversationId: 1, turnToken: "fixture",
  };
  expect(isValidExternalToolRequestMessage(request)).toBe(true);
  expect(isValidExternalToolRequestMessage({ ...request, callId: "a".repeat(64) })).toBe(true);
  expect(isValidExternalToolRequestMessage({ ...request, callId: "a\ninvalid" })).toBe(false);
  expect(isValidExternalToolRequestMessage({ ...request, callId: "a".repeat(257) })).toBe(false);
});

it("omits unsupported memory/attachment fields for old workers and preserves an explicitly empty MCP allowlist", () => {
  const run = req();
  const dispatch = (envCapabilities: readonly string[]) => buildExternalAgentRunRequest({
    ticket: {
      id: run.taskId, role: "analyst", title: "Review", scope: "project", goal: "check", status: "running", envId: "local",
      workspaceDir: run.cwd, readOnly: true, runEpoch: 1, projectId: "test", createdAt: 1, updatedAt: 1,
      originTopicId: "root", originConversationId: 1, workerConversationId: 2, commandId: "task",
      externalExecution: { binding: agent, workspaceMode: "read_only", instructions: "check" },
    } as P.TicketRecord, runEpoch: 1, runId: run.requestId, isResumingNativeSession: false,
    materialized: [{ id: "attachment", path: join(run.cwd, "file.png"), name: "file.png", mimeType: "image/png", size: 10 }],
    hasConnections: false, memoryEnabled: true, memoryMode: "builtin", enabledMcpTools: [], envCapabilities,
  });
  const legacy = dispatch(["external-agents"]);
  for (const key of ["memoryMode", "memoryEnabled", "developerInstructions", "attachments", "modelRequirement"]) {
    expect(Object.hasOwn(legacy, key)).toBe(false);
  }
  expect(legacy.enabledMcpTools).toEqual([]);
  expect(isExternalAgentRequest(legacy)).toBe(true);
  const newer = dispatch(EXTERNAL_AGENT_NODE_CAPABILITIES);
  expect(newer.attachments).toHaveLength(1);
  expect(newer.enabledMcpTools).toEqual([]);
  expect(isExternalAgentRequest(newer)).toBe(true);
  const d: P.ExternalAgentDetection = {
    kind: "acp", installed: true, authenticated: null, models: [],
    capabilities: { collaboration: true, models: true, permissions: true, cancel: true, resume: true, terminalEvidence: "native" },
  };
  setWireHints(d, { httpMcp: false, imageInput: false, nativeWebSearch: true, nativeBrowser: false });
  expect(isExternalAgentResponse({ type: "detection", detection: d })).toBe(true);
  expect(Object.keys(d.capabilityHints!)).toEqual(["imageInput", "nativeWebSearch", "nativeBrowser"]);
  expect(detectedToolHints(d)).toMatchObject({ httpMcp: false, imageInput: false });
});

it("advertises immutable MCP lists to running sessions and only grants newly enabled tools to a new connection", async () => {
  const commands: string[] = [];
  const options = {
    runId: "run", taskId: "task", runEpoch: 1, conversationId: 1, turnToken: "fixture", cwd: useTempDir("kulo-tools-"),
    handler: async (i: { name: string }) => { commands.push(i.name); return { ok: true }; },
  };
  const allow = ["kulo_tasks"];
  const earlier = await startMainBrainMcp({ ...options, enabledTools: allow });
  registerCleanup(() => earlier.close());
  allow.push("kulo_dispatch");
  const later = await startMainBrainMcp({ ...options, runId: "run-2", enabledTools: allow });
  registerCleanup(() => later.close());
  const worker = await startExternalAgentMcp({ ...options, allowSubagents: true, enabledTools: [] });
  registerCleanup(() => worker.close());
  const rpc = async (server: { url: string; headers: { value: string }[] }, method: string, params?: Record<string, unknown>) => {
    const { body } = await callMcpJsonRpc(server.url, server.headers[0]!.value, { jsonrpc: "2.0", id: 9, method, params });
    return body as { result?: { tools?: Array<{ name: string }>; capabilities?: { tools?: { listChanged: boolean } } }; error?: { code: number } };
  };
  const list = async (server: typeof earlier.server | typeof worker.server) =>
    (await rpc(server, "tools/list")).result?.tools?.map(t => t.name);
  expect((await rpc(earlier.server, "initialize")).result?.capabilities?.tools?.listChanged).toBe(false);
  expect(await list(earlier.server)).toEqual(["kulo_tasks"]);
  expect(await list(worker.server)).toEqual([]);
  const args = { name: "kulo_dispatch", arguments: { goal: "check" } };
  expect((await rpc(earlier.server, "tools/call", args)).error?.code).toBe(-32602);
  expect(commands).toEqual([]);
  expect(await list(later.server)).toContain("kulo_dispatch");
  expect((await rpc(later.server, "tools/call", args)).error).toBeUndefined();
  expect(commands).toEqual(["kulo_dispatch"]);
  expect(await list(earlier.server)).toEqual(["kulo_tasks"]);
});

it("inspects a durable accepted receipt across restart and never restarts the task after a changed tool grant", async () => {
  const r = req();
  const fake = createFakeAcpPipe({ onTurn: t => { t.emitText("done"); t.finish(); } });
  const open = () => {
    const service = new ExternalAgentService({
      envId: agent.envId, rootDir: r.cwd, pipeFactory: fake.pipeFactory,
      projectRegistry: new ProjectDirectoryRegistry({
        deviceId: agent.envId, filePath: join(r.cwd, "private", "grants.json"), scratchRoot: join(r.cwd, "scratch"),
      }),
    });
    registerCleanup(() => service.close());
    return service;
  };
  const accepted = { ...r, cwd: join(r.cwd, "workspace"), enabledMcpTools: ["kulo_task_report"] };
  const first = open();
  await first.request(accepted);
  const old = await waitFor(async () => {
    const result = await first.request({ operation: "inspect", runId: r.requestId });
    return result.type === "run" && result.run.quiescent && result.run;
  });
  expect(old.state).toBe("completed");
  await first.close();
  const restarted = open();
  const retry = await restarted.request(accepted);
  expect(retry).toMatchObject({ type: "run", run: { id: r.requestId, state: "completed", text: "done" } });
  await expect(restarted.request({ ...accepted, enabledMcpTools: ["kulo_task_report", "kulo_task_context"] })).rejects.toThrow("reused");
  await expect(restarted.request({ ...accepted, requestId: "new-id" })).rejects.toThrow("already has a receipt");
  expect(fake.sent.filter(m => m.method === "session/prompt")).toHaveLength(1);
});

it("identifies legacy Codex input fallbacks without classifying command or scoped approvals as questions", () => {
  const id = "codex:" + "a".repeat(64);
  const check = (choices: P.ExternalAgentPermission["choices"]) => isLegacyCodexQuestion("codex", ["external-agents"], { id, title: "name", choices });
  expect(check([{ id: "continue", label: "Proceed with best judgment" }, { id: "decline", label: "Cancel" }])).toBe(true);
  expect(check([{ id: "0", label: "是" }, { id: "1", label: "否" }])).toBe(true);
  expect(check([{ id: "0", label: "accept" }, { id: "1", label: "decline" }])).toBe(false);
  expect(check([{ id: "turn", label: "Allow for this turn" }, { id: "deny", label: "Reject" }])).toBe(false);
});

it("allows explicit chat-only operation without mounting ungranted tools on an ACP client lacking HTTP MCP", async () => {
  const r = req();
  const acp = createFakeAcpPipe({ httpMcp: false, onTurn: t => { t.emitText("answer"); t.finish(); } });
  const service = new ExternalAgentService({
    envId: agent.envId, rootDir: r.cwd, pipeFactory: acp.pipeFactory,
    projectRegistry: new ProjectDirectoryRegistry({
      deviceId: agent.envId, filePath: join(r.cwd, "private", "grants.json"), scratchRoot: join(r.cwd, "scratch"),
    }),
  });
  registerCleanup(() => service.close());
  const start = async (tools: string[], n: number) => {
    const requestId = r.requestId + n;
    await service.request({ ...r, requestId, runEpoch: n, mainBrain: { ...mb, warmSession: false, enabledMcpTools: tools } });
    return waitFor(async () => {
      const res = await service.request({ operation: "inspect", runId: requestId });
      return res.type === "run" && res.run.quiescent && res.run;
    });
  };
  const chat = await start([], 1);
  expect(chat.error).toBeUndefined();
  expect(chat).toMatchObject({ state: "completed", text: "answer" });
  expect(acp.sent.find((m) => m.method === "session/new")?.params?.mcpServers).toEqual([]);
  expect(await start(["kulo_dispatch"], 2)).toMatchObject({ state: "failed", error: expect.stringMatching(/HTTP MCP/) });
  expect(acp.sent.filter(m => m.method === "session/new")).toHaveLength(1);
  expect(acp.sent.filter(m => m.method === "session/prompt")).toHaveLength(1);
});

it("blocks old free-input-as-approval runs before any choice or automatic replay is dispatched", async () => {
  const requests: string[] = [];
  const { fx: { hub }, project, acp, member } = await createCodexHubFixture({
    roleId: "old-codex", projName: "Legacy", files: { "report.txt": "draft" },
    onCodexTurn: () => {},
    onReq: async (req, next) => {
      requests.push(req.operation);
      const res = await next();
      if (req.operation === "inspect" && res.type === "run" && res.run.state === "running") {
        return { type: "run", run: {
          ...res.run, state: "waiting",
          permissions: [{ id: "codex:" + "a".repeat(64), title: "Which report?", choices: [
            { id: "continue", label: "Proceed with best judgment" }, { id: "decline", label: "Cancel" },
          ] }],
        } };
      }
      return res;
    },
  });
  const desc = hub.envManager.getEnvDescriptor("local")!;
  vi.spyOn(hub.envManager, "getEnvDescriptor").mockImplementation(() => ({
    ...desc, capabilities: desc.capabilities.filter(c => c !== P.EXTERNAL_AGENT_CLARIFICATION_CAPABILITY),
  }));
  const ticket = await hub.dispatchTicket({
    commandId: "legacy-question", title: "Test", goal: "Review", scope: "report.txt",
    memberId: member.id, projectId: project.id, workspaceMode: "staged",
  });
  const outcome = await waitFor(async () => {
    const t = (await hub.harness.snapshot(KuloStateDoc, BG))?.tickets?.[ticket.id];
    return t?.status === "waiting" && t;
  }, 7000);
  expect(outcome.latestReport?.summary).toContain("升级");
  expect(outcome.externalExecution?.pendingPermissions).toBeUndefined();
  expect(requests).not.toContain("respond");
  expect(requests).not.toContain("answer");
  expect(requests.filter((x) => x === "run")).toHaveLength(1);
  expect(acp.sent.filter((m) => m.method === "turn/start")).toHaveLength(1);
});
