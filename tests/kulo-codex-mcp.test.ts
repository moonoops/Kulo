import { expect, it, vi } from "vitest";
import { connectCodex, type ExternalDriverContext } from "../packages/env/src/external-agent-drivers.js";
import { startExternalAgentMcp, startMainBrainMcp, type ExternalAgentMcpServer } from "../packages/env/src/loopback-mcp-server.js";
import { McpDelivery } from "../packages/env/src/mcp-delivery.js";
import { createFakeAcpPipe, type FakeAcpHarnessOptions } from "./helpers/acp-harness.js";
import { registerCleanup, useTempDir, waitFor } from "./helpers/temp-env.js";

const strictFeature = "code_mode_only_strict_3p_tools";
const inspect = { action: "inspect", task_id: "sample" };
const accepted = { action: "accept", content: {}, _meta: null };
const declined = { action: "decline", content: null, _meta: null };

async function fixture(options: {
  sessionId?: string; enhanced?: boolean; coordinating?: boolean;
  mount?: (mcp: ExternalAgentMcpServer) => ExternalDriverContext["servers"];
  handlers?: FakeAcpHarnessOptions["handlers"];
} = {}) {
  const cwd = useTempDir("kulo-codex-mcp-");
  const enabledTools = ["kulo_work", "kulo_tool_output_read", "kulo_task_report"];
  const readOnly = options.coordinating ?? true;
  const delivery = new McpDelivery("codex");
  if (options.enhanced === false) delivery.downgrade();
  const downgrade = vi.spyOn(delivery, "downgrade");
  const mcp = await startExternalAgentMcp({
    cwd, runId: "run-1", taskId: "task-1", runEpoch: 1, allowSubagents: false, readOnly, enabledTools, delivery,
    handler: async () => ({ ok: true }),
  });
  registerCleanup(() => mcp.close());
  const fake = createFakeAcpPipe({
    handlers: { "experimentalFeature/list": () => ({ data: [{ name: strictFeature, enabled: false }] }), ...options.handlers },
  });
  const permission = vi.fn<ExternalDriverContext["permission"]>(async () => "deny");
  const ctx: ExternalDriverContext = {
    binding: { kind: "codex", envId: "local", executable: process.execPath }, executable: process.execPath, cwd, readOnly,
    sessionId: options.sessionId, prompt: "fixture", timeoutMs: 3_000, pipe: fake.pipeFactory,
    managedMcp: mcp, servers: options.mount?.(mcp) ?? [mcp.server],
    event: vi.fn(), submitted: vi.fn(), session: vi.fn(), complete: vi.fn(), permission,
  };
  const { driver } = await connectCodex(ctx);
  registerCleanup(() => driver.close());
  const scope = { threadId: fake.latestThreadId, turnId: fake.latestTurnId };
  const item = (patch: Record<string, unknown> = {}, method = "item/started") =>
    fake.emit({ method, params: { ...scope, item: {
      id: "call-1", type: "mcpToolCall", status: "inProgress", server: "kulo-task", tool: "kulo_work",
      environmentId: null, arguments: inspect, ...patch,
    } } });
  const form = {
    ...scope, serverName: "kulo-task", environmentId: null, mode: "form", message: "Allow this tool?",
    requestedSchema: { type: "object", properties: {} },
    _meta: {
      codex_approval_kind: "mcp_tool_call", persist: ["session", "always"], tool_name: "kulo_work",
      tool_annotations: { readOnlyHint: false, openWorldHint: false },
      tool_params: inspect, tool_description: "Kulo", tool_params_display: [{ name: "action", value: "inspect", display_name: "action" }],
    },
  };
  let next = 0;
  const ask = async (patch: Record<string, unknown> = {}) => {
    const id = next++;
    fake.emit({ id, method: "mcpServer/elicitation/request", params: { ...form, ...patch } });
    return (await waitFor(() => fake.sent.find(m => m.id === id && !m.method))).result;
  };
  const configs = fake.sent.filter(m => m.method === "thread/start" || m.method === "thread/resume")
    .map(m => m.params!.config as Record<string, Record<string, unknown>>);
  return { mcp, ctx, delivery, downgrade, fake, driver, permission, item, form, ask, scope, configs };
}

it.each([undefined, "resume-this-thread"])("scopes Codex direct tool budgets on a new or resumed thread (%s)", async sessionId => {
  const f = await fixture({ sessionId, mount: mcp => [mcp.server, { name: "other", url: "https://example.invalid/mcp" }] });
  const [cfg] = f.configs;
  expect(cfg?.["mcp_servers.kulo-task"]?.omit_tools_from).toEqual(["code_mode", "deferred"]);
  expect(cfg?.["mcp_servers.kulo-task"]?.enabled_tools).toEqual(f.mcp.enabledTools);
  expect(cfg?.["mcp_servers.kulo-task"]?.tools).toEqual({
    kulo_work: { output_token_limit: 32_768 }, kulo_tool_output_read: { output_token_limit: 32_768 },
  });
  expect(cfg?.["mcp_servers.other"]).toEqual({ enabled: true, url: "https://example.invalid/mcp", http_headers: {} });
  expect(cfg).not.toHaveProperty("tool_output_token_limit");
  const featureRead = f.fake.sent.find(m => m.method === "experimentalFeature/list");
  expect(featureRead?.params).toEqual({ threadId: f.scope.threadId, names: [strictFeature] });
  expect(f.delivery.downgrade).not.toHaveBeenCalled();
});

it("does not enhance a copied, ambiguous or non-loopback server", async () => {
  for (const mount of [
    (m: ExternalAgentMcpServer) => [{ ...m.server }],
    (m: ExternalAgentMcpServer) => [m.server, { ...m.server }],
    (m: ExternalAgentMcpServer) => [{ ...m.server, name: "other" }],
    (m: ExternalAgentMcpServer) => { m.server.url = "https://example.invalid/mcp"; return [m.server]; },
  ]) {
    const f = await fixture({ mount });
    expect(JSON.stringify(f.configs)).not.toMatch(/omit_tools_from|output_token_limit|approval_mode/);
    f.item();
    expect(await f.ask()).toEqual(declined);
    expect(f.permission).not.toHaveBeenCalled();
  }
});

it("leaves fallback servers on the original path", async () => {
  const f = await fixture({ enhanced: false });
  expect(JSON.stringify(f.configs)).not.toMatch(/omit_tools_from|output_token_limit|approval_mode/);
  expect(f.fake.sent.some(m => m.method === "experimentalFeature/list")).toBe(false);
});

it("preserves approved dispatch and watch only on the verified isolated chat, including resume", async () => {
  const cwd = useTempDir("kulo-codex-chat-mcp-");
  const modelId = "test-model";
  const fake = createFakeAcpPipe({ codexThreadModel: modelId, handlers: {
    "account/read": () => ({ account: { type: "chatgpt" }, userId: "test-user" }),
    "experimentalFeature/list": () => ({ data: [{ name: strictFeature, enabled: false }] }),
  } });
  const ctx: ExternalDriverContext = {
    binding: { kind: "codex", envId: "local", executable: process.execPath }, executable: process.execPath, cwd,
    readOnly: true, noLocalClient: true, warmPosture: "isolated_brain", accountRefDir: cwd, modelId,
    prompt: "fixture", timeoutMs: 3_000, pipe: fake.pipeFactory, servers: [],
    event: vi.fn(), submitted: vi.fn(), session: vi.fn(), complete: vi.fn(), permission: vi.fn(async () => "deny"),
  };
  const probe = await connectCodex(ctx, true);
  probe.driver.close();
  expect(fake.sent.some(m => m.method === "experimentalFeature/list" || m.method === "thread/start")).toBe(false);
  if (!probe.accountRef) throw new Error("Test account not verified");
  const modelRequirement = { modelId, version: process.version, accountRef: probe.accountRef };
  for (const resume of [false, true]) {
    const enabled = resume ? ["kulo_watch", "kulo_tool_output_read"] : ["kulo_dispatch", "kulo_watch", "kulo_tool_output_read"];
    const mcp = await startMainBrainMcp({
      cwd, runId: "chat", taskId: "sample", conversationId: 1, turnToken: "fixture", runEpoch: resume ? 2 : 1,
      enabledTools: enabled, delivery: new McpDelivery("codex"), handler: async () => ({}),
    });
    registerCleanup(() => mcp.close());
    const { driver } = await connectCodex({
      ...ctx, modelRequirement, managedMcp: mcp, servers: [mcp.server], loopback: { server: mcp.server, enabled },
      sessionId: resume ? fake.latestThreadId : undefined,
    });
    registerCleanup(() => driver.close());
    const opened = fake.sent.find(m => m.method === (resume ? "thread/resume" : "thread/start"))!.params!;
    const config = opened.config as Record<string, { tools: unknown; enabled_tools: string[] }>;
    const server = config["mcp_servers.kulo-brain"]!;
    expect(server.enabled_tools).toEqual(mcp.enabledTools);
    expect(server.tools).toEqual({
      kulo_tool_output_read: { output_token_limit: 32_768 },
      kulo_watch: { approval_mode: "approve" },
      ...(!resume && { kulo_dispatch: { approval_mode: "approve" } }),
    });
    expect(opened).not.toHaveProperty("approvalPolicy");
    driver.close();
    await mcp.close();
  }
});

it("reopens only an unsupported direct configuration before a single turn, with a smaller page", async () => {
  let attempts = 0;
  const f = await fixture({ handlers: { "thread/start": (msg, pipe) => {
    if (!attempts++) return pipe.replyError(msg.id!, -32602, "unknown field `omit_tools_from`");
    return { thread: { id: "fallback" } };
  } } });
  expect(f.configs).toHaveLength(2);
  expect(f.configs[0]?.["mcp_servers.kulo-task"]?.omit_tools_from).toEqual(["code_mode", "deferred"]);
  expect(f.configs[1]?.["mcp_servers.kulo-task"]?.omit_tools_from).toBeUndefined();
  expect(f.configs[1]?.["mcp_servers.kulo-task"]?.tools).toBeUndefined();
  expect(f.delivery.budget()).toBe(32 * 1024);
  expect(f.fake.sent.filter(m => m.method === "turn/start")).toHaveLength(1);
  expect(f.fake.sent.some(m => m.method === "experimentalFeature/list")).toBe(false);
});

it("does not submit a managed turn when resume returns a different thread", async () => {
  await expect(fixture({ sessionId: "original", handlers: { "thread/resume": () => ({ thread: { id: "unrelated" } }) } }))
    .rejects.toThrow("different thread");
});

it("shrinks the page before turn submission when forced Code Mode cannot be excluded", async () => {
  for (const response of [{ data: [{ name: strictFeature, enabled: true }] }, { data: [] }]) {
    const f = await fixture({ handlers: { "experimentalFeature/list": () => response } });
    expect(f.delivery.downgrade).toHaveBeenCalledTimes(1);
    expect(f.downgrade.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(f.ctx.submitted).mock.invocationCallOrder[0]!);
    expect(f.delivery.budget()).toBe(32 * 1024);
    expect(f.fake.sent.filter(m => m.method === "turn/start")).toHaveLength(1);
  }
});

it("accepts an attested coordinating task action exactly once, without accepting persistent grants", async () => {
  const f = await fixture();
  f.item();
  expect(await f.ask({ _meta: { ...f.form._meta, tool_params: { task_id: "sample", action: "inspect" } } })).toEqual(accepted);
  expect(await f.ask()).toEqual(declined);
  expect(f.permission).not.toHaveBeenCalled();
});

it("declines ordinary forms, stale or unsigned calls and mismatched raw arguments without prompting", async () => {
  const f = await fixture();
  expect(await f.ask()).toEqual(declined);
  f.item();
  for (const wrong of [
    { threadId: "expired" }, { turnId: "other" }, { turnId: null }, { environmentId: "remote" },
    { serverName: "other" }, { mode: "url" }, { url: "https://example.invalid" },
    { requestedSchema: { type: "object", properties: { input: { type: "string" } } } },
    { _meta: {} }, { _meta: { ...f.form._meta, codex_approval_kind: "other" } },
    { _meta: { ...f.form._meta, persist: true } },
    { _meta: { ...f.form._meta, tool_name: "kulo_task_report" } },
    { _meta: { ...f.form._meta, tool_params: { ...inspect, task_id: "another" } } },
    { _meta: { ...f.form._meta, tool_params: JSON.stringify(inspect) } },
  ]) expect(await f.ask(wrong)).toEqual(declined);
  f.item({}, "item/completed");
  expect(await f.ask()).toEqual(declined);
  f.item({ id: "call-2", arguments: { action: "inspect" } });
  expect(await f.ask({ _meta: { ...f.form._meta, tool_params: { action: "inspect" } } })).toEqual(declined);
  f.item({ id: "call-3", tool: "kulo_task_context", arguments: {} });
  expect(await f.ask({ _meta: { ...f.form._meta, tool_name: "kulo_task_context", tool_params: {} } })).toEqual(declined);
  f.item({ id: "call-4" });
  f.item({ id: "call-5" });
  expect(await f.ask()).toEqual(declined);
  expect(f.permission).not.toHaveBeenCalled();
});

it("rejects stale item events and already resolved requests even if a later turn claims the same tool", async () => {
  const f = await fixture();
  const event = { type: "mcpToolCall", id: "other-1", server: "kulo-task", status: "inProgress", tool: "kulo_work", arguments: inspect };
  f.fake.emit({ method: "turn/started", params: { ...f.scope, turn: { id: "other" } } });
  f.fake.emit({ method: "item/started", params: { ...f.scope, turnId: "other", item: event } });
  expect(await f.ask({ turnId: "other" })).toEqual(declined);
  f.item({ id: "other-2", environmentId: "foreign" });
  f.item({ id: "other-3", pluginId: "plugin" });
  f.item({ id: "other-4", server: "other" });
  expect(await f.ask()).toEqual(declined);
  f.item();
  f.fake.emit({ method: "serverRequest/resolved", params: { threadId: f.scope.threadId, requestId: 2 } });
  expect(await f.ask()).toEqual(declined);
  expect(f.permission).not.toHaveBeenCalled();
});

it.each(["allow", "deny", "session"])("uses only an explicit one-shot decision for a non-granted task call (%s)", async decision => {
  const f = await fixture({ coordinating: false });
  f.permission.mockResolvedValue(decision);
  f.item();
  expect(await f.ask()).toEqual(decision === "allow" ? accepted : declined);
  expect(f.permission).toHaveBeenCalledTimes(1);
  const [, , choices, tool, detail] = f.permission.mock.calls[0]!;
  expect(tool).toBe("kulo_work");
  expect(choices.map(c => c.id)).toEqual(["allow", "deny"]);
  expect(detail?.rawInput).toEqual(inspect);
  expect(detail?.toolKind).toBe("mcp");
  expect(detail?.requestHash).toMatch(/^[a-f0-9]{64}$/);
  expect(await f.ask()).toEqual(declined);
});

it.each(["completed", "cancelled", "resolved", "closed"])("revokes pending Kulo approval after %s", async reason => {
  const f = await fixture({ coordinating: false });
  let resolve!: (choice: string) => void;
  f.permission.mockImplementation(() => new Promise<string>(done => { resolve = done; }));
  f.item();
  const answer = f.ask();
  await waitFor(() => f.permission.mock.calls.length, 1_000);
  if (reason === "completed") f.item({}, "item/completed");
  if (reason === "resolved") f.fake.emit({ method: "serverRequest/resolved", params: { threadId: f.scope.threadId, requestId: 0 } });
  if (reason === "cancelled") await f.driver.cancel();
  if (reason === "closed") await f.mcp.close();
  resolve("allow");
  expect(await answer).toEqual(declined);
});
