import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { compile } from "@earendil-works/pi-schema";
import { EnvManager, type MainBrainToolHandler } from "@kulo/env";
import type * as P from "@kulo/protocol";
import { ExternalAgentService } from "../packages/env/src/external-agents.js";
import { startMainBrainMcp, validateMainBrainToolArguments } from "../packages/env/src/loopback-mcp-server.js";
import { ProjectDirectoryRegistry } from "../packages/env/src/project-directories.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { createOrchestratorToolsExtension, type OrchestratorController } from "../packages/hub/src/tools-router.js";
import { callMcpJsonRpc, createFakeAcpPipe } from "./helpers/acp-harness.js";
import { contentText, createHubFixture } from "./helpers/hub-harness.js";
import { registerCleanup, stubEnv, waitFor } from "./helpers/temp-env.js";

const requested = "fixture-astra";
const command = { goal: "Inspect synthetic module", target_device: "local", inline_wait_ms: 0 };

afterEach(() => vi.restoreAllMocks());

it("distinguishes immediate and scheduled dispatch without accepting placeholder schedule fields", async () => {
  const dispatchTicket = vi.fn(async () => ({ id: "T-1" }));
  const ext = createOrchestratorToolsExtension({ dispatchTicket } as unknown as OrchestratorController, []);
  const tool = ext.tools!.find(t => t.name === "kulo_dispatch")!;
  const valid = compile(tool.parameters).check;
  const base = { command_id: "schedule", title: "Verify", goal: "Check", scope: "sample" };
  const execute_at = "2030-01-01T09:00:00+08:00";
  const invoke = (args: object) => tool.execute(args as never, { callId: "test", conversationId: 1, taskId: 1 } as never, BG);
  for (const extra of [{ execute_at: "" }, { repeat_every_seconds: 0 }, { execute_at, repeat_every_seconds: 1.5 }]) {
    const args = { ...base, ...extra };
    expect(valid(args), JSON.stringify(extra)).toBe(false);
    const error = await invoke(args);
    expect(error.isError).toBe(true);
    expect(JSON.parse(contentText(error.output)).details.path).toBe(extra.execute_at === "" ? "/execute_at" : "/repeat_every_seconds");
  }
  expect(dispatchTicket).not.toHaveBeenCalled();
  for (const args of [base, { ...base, execute_at }, { ...base, execute_at, repeat_every_seconds: 1 }]) {
    expect(valid(args)).toBe(true);
    await invoke(args);
    expect(dispatchTicket).toHaveBeenLastCalledWith(expect.objectContaining({
      executeAt: "execute_at" in args ? args.execute_at : undefined,
      repeatEverySeconds: "repeat_every_seconds" in args ? args.repeat_every_seconds : undefined,
    }), BG);
  }
});

it("rejects stale direct built-in dispatch calls without accidentally creating self work", async () => {
  const dispatchTicket = vi.fn(async (_input: unknown) => ({ id: "T-1" }));
  const ext = createOrchestratorToolsExtension({ dispatchTicket } as unknown as OrchestratorController, []);
  const tool = ext.tools!.find(t => t.name === "kulo_dispatch")!;
  const invoke = (args: Record<string, unknown>) => tool.execute({
    command_id: "handoff", title: "Verify", goal: "Check", scope: "sample", ...args,
  } as never, { callId: "test", conversationId: 1, taskId: 1 } as never, BG);
  for (const args of [
    { role: "coder" }, { agent: "Test" }, { workspace_dir: "/tmp/path" }, { model_id: "alias" },
    { provider_override: "stale" }, { member_id: "valid", model_override: "stale" }, { thinking_level: "high" },
    { member_id: null }, { member_id: " " }, { assignment_versions: ["1"] }, { assignment_versions: [0] },
  ]) {
    expect((await invoke(args)).isError, JSON.stringify(args)).toBe(true);
  }
  expect((await invoke({ member_id: "member-1", assignment_versions: [2] })).isError).toBe(true);
  expect(dispatchTicket).not.toHaveBeenCalled();
  await invoke({});
  expect(dispatchTicket).toHaveBeenCalledTimes(1);
  expect(dispatchTicket.mock.calls[0]![0]).not.toHaveProperty("memberId");
});

it("accepts self execution but rejects all member, rule and model overrides in the main MCP", () => {
  const valid = (args: Record<string, unknown>) => validateMainBrainToolArguments("kulo_dispatch", args);
  expect(valid(command)).toBe(true);
  expect(valid({ goal: command.goal })).toBe(true);
  expect(valid({ ...command, member_id: "member-check" })).toBe(false);
  expect(valid({ ...command, assignment_versions: [1, 2] })).toBe(false);
  for (const assignment_versions of [["1"], [0], [false], [1.1], [Number.MAX_SAFE_INTEGER + 1], [null], true]) {
    expect(valid({ ...command, assignment_versions })).toBe(false);
  }
  expect(valid({ goal: command.goal, model_id: requested })).toBe(false);
  expect(valid({ ...command, model_id: requested })).toBe(false);
  expect(valid({ ...command, member_id: "   " })).toBe(false);
  expect(valid({ ...command, agent: "codex" })).toBe(false);
  for (const model_id of ["", "  ", "wrong id", "x\ny", " x", null, false, 12, "a".repeat(257)]) {
    expect(valid({ ...command, model_id })).toBe(false);
  }
});

it("takes a verified Codex client from quick-connect through the live main MCP and native worker thread without a gateway", async () => {
  stubEnv({ OPENAI_API_KEY: "", CODEX_API_KEY: "" });
  const capture = vi.spyOn(EnvManager.prototype, "setMainBrainToolHandler");
  const { hub, localEnvRoot, dir, startHttpServer } = await createHubFixture({
    enableLocalEnv: true, config: { model: { defaultModel: "", apiKey: "" } },
  });
  const main = capture.mock.calls.find(([h]) => h)?.[0] as MainBrainToolHandler;
  expect(typeof main).toBe("function");
  const { api } = await startHttpServer();
  const models = [{ id: "default-A", model: "default-A", isDefault: true }, { id: requested, model: requested, supportedReasoningEfforts: [{ reasoningEffort: "medium" }] }];
  const turns: string[] = [];
  const pipe = createFakeAcpPipe({
    handlers: {
      "model/list": () => ({ data: models }),
      "account/read": () => ({ account: { type: "chatgpt" }, userId: "synthetic-account" }),
      "thread/start": msg => ({
        thread: { id: "fixture-thread-" + turns.length, ephemeral: msg.params?.ephemeral === true }, model: msg.params?.model,
      }),
    },
    onCodexTurn(params, channel) {
      const verify = JSON.stringify(params.input).match(/KULO_AGENT_VERIFY_[a-f0-9]+/)?.[0];
      turns.push(String(params.model));
      channel.emit({ method: "item/agentMessage/delta", params: { threadId: params.threadId, delta: verify ?? "worker-artifact" } });
      channel.emit({ method: "turn/completed", params: { threadId: params.threadId, turn: { id: "t", status: "completed" } } });
    },
  });
  const service = new ExternalAgentService({
    envId: "local", rootDir: localEnvRoot, pipeFactory: pipe.pipeFactory,
    projectRegistry: new ProjectDirectoryRegistry({
      deviceId: "local", filePath: join(dir, "mock-grants.json"), scratchRoot: join(localEnvRoot, "scratch"),
    }),
  });
  registerCleanup(() => service.close());
  let pending: Extract<P.ExternalAgentRequest, { operation: "run" }> | undefined;
  let finish = false;
  vi.spyOn(hub.envManager, "requestExternalAgent").mockImplementation(async (id, req) => {
    if (id !== "local") throw new Error("Unexpected device");
    if (req.operation === "run" && req.mainBrain) pending = req;
    if (req.operation === "prewarm" && req.binding.kind === "antigravity") return { type: "detection", detection: {} } as never;
    if (pending && (req === pending || ("runId" in req && req.runId === pending.requestId))) {
      return { type: "run", run: {
        id: pending.requestId, kind: pending.binding.kind, taskId: pending.taskId, runEpoch: pending.runEpoch,
        state: finish ? "completed" : "running", permissions: [], events: [], nextSequence: 1, confirmedModelId: pending.modelId,
        text: finish ? "checked" : "", quiescent: finish,
      } };
    }
    return service.request(req);
  });
  // Node is used solely for --version. Both native runtimes have synthetic transports.
  const connected = await api.post<P.ExternalAgentQuickConnectResult>("/api/external-clients/connect", {
    commandId: "connect", clientId: "ui", kind: "codex", envId: "local", executable: process.execPath, runTest: true,
  });
  expect(connected.status, "roundtrip").toBe(200);
  expect(connected.data.enabled).toBe(true);
  expect(turns).toEqual(["default-A"]);
  expect(pipe.sent.find(m => m.method === "thread/start")?.params?.ephemeral).toBe(true);
  const saved = (await hub.harness.snapshot(KuloSettingsDoc, BG))!.externalClients!["codex:local"]!;
  expect(Boolean(saved.accountRef)).toBe(true);
  expect(JSON.stringify(connected.data)).not.toContain("accountRef");
  const client = { id: "antigravity:local", kind: "antigravity", envId: "local", verifiedAt: 1,
    models: [{ id: "fixture-neon", name: "Neon" }], updatedAt: 1 } satisfies P.ExternalClientConnection;
  await hub.harness.commit(async tx => {
    (await tx.doc(KuloSettingsDoc)).externalClients![client.id] = client;
  }, BG);
  await hub.refreshLiveSettings(BG);
  await hub.updateSettingsBlock("model", hub.getSettingsView().blocks.model.revision, {
    mainBrain: { clientId: client.id, provider: "acp:antigravity", modelId: "fixture-neon", thinkingLevel: "medium" },
  });
  const reviewer = await hub.collaboration.saveAgent({
    name: "Reviewer", instructions: "Inspect synthetic modules.", memory: "",
    assistant: { defaultModel: "", thinkingLevel: "medium", mainBrain: {
      provider: "acp:codex", clientId: saved.id, modelId: requested, thinkingLevel: "medium",
    } },
  });
  const turn = async (topicId: string, message: string) => {
    pending = undefined;
    finish = false;
    const answering = hub.sendUserMessage(message, {topicId}, BG);
    const active = await waitFor(() => pending, 5000);
    const { conversationId, turnToken } = active.mainBrain!;
    const mcp = await startMainBrainMcp({
      runId: active.requestId, taskId: active.taskId, runEpoch: active.runEpoch, cwd: dir, conversationId, turnToken,
      handler: inv => main({ ...inv, envId: "local" }),
    });
    registerCleanup(() => mcp.close());
    const call = async (name: string, args: Record<string, unknown>, rejected = false) => {
      const res = await callMcpJsonRpc(mcp.server.url, mcp.server.headers[0]!.value, {
        jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
      });
      const result = res.body.result as { isError?: boolean; content: { text: string }[] };
      expect(Boolean(result.isError), result.content[0]?.text?.slice(0, 140)).toBe(rejected);
      return result.content[0]!.text;
    };
    return {active, call, done: async () => { finish = true; await (await answering).wait(BG); }};
  };
  const root = await turn("root", "Which members can inspect this module?");
  try {
    const env = await root.call("kulo_tasks", { action: "environment" });
    const members = await root.call("kulo_tasks", { action: "members" });
    expect(members).toContain(reviewer.id);
    expect(members).not.toContain(saved.accountRef!);
    expect(members).not.toContain(requested);
    expect(env).not.toContain(requested);
    expect(env).not.toContain(saved.accountRef!);
    expect(root.active.prompt).not.toContain(saved.accountRef!);
    await root.call("kulo_dispatch", { ...command, member_id: reviewer.id }, true);
    expect(Object.keys((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets)).toHaveLength(0);
  } finally { await root.done(); }
  const direct = await turn(reviewer.topicId, "Please inspect the module.");
  try {
    const ticketId = JSON.parse(await direct.call("kulo_dispatch", command)).ticket.id;
    const read = async () => (await hub.harness.snapshot(KuloStateDoc, BG))!.tickets[ticketId]!;
    await waitFor(async () => ["ready", "failed", "blocked", "waiting"].includes((await read()).status), 6000);
    expect((await read()).memberExecution?.memberId).toBe(reviewer.id);
    expect((await read()).executionRoute?.kind).toBe("own");
    expect((await read()).originTopicId).toBe(reviewer.topicId);
    expect((await read()).status).toBe("ready");
    expect((await read()).externalExecution?.confirmedModelId).toBe(requested);
    expect(turns).toEqual(["default-A", requested]);
    expect(pipe.sent.filter(m => m.method === "thread/start").map(m => m.params?.ephemeral)).toEqual([true, undefined]);
    expect(JSON.stringify(await hub.inspectTicketDetail(ticketId))).not.toContain(saved.accountRef!);
  } finally {
    await direct.done();
  }
});
