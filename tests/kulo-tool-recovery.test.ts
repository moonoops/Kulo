import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EXTERNAL_AGENT_MCP_TOOL_NAMES, MAIN_BRAIN_MCP_TOOL_NAMES, type ExternalAgentRun,
} from "@kulo/protocol";
import {
  startMainBrainMcp, startExternalAgentMcp, type LoopbackMcpServer,
} from "../packages/env/src/loopback-mcp-server.js";
import { inputHandlers } from "../packages/env/src/external-agent-input.js";
import { buildPiLaunchArgs } from "../packages/env/src/external-agent-pi.js";
import { decideMainBrainPermission } from "../packages/env/src/main-brain-permission-policy.js";
import { schemaIssue, type SchemaField } from "../packages/env/src/mcp-input-schema.js";
import { mainContracts, workerContracts } from "../packages/env/src/mcp-tool-contracts.js";
import { readOnlyWorkerContracts } from "../packages/env/src/mcp-tool-scope.js";

import { createCapabilityKernel } from "../packages/hub/src/capability-kernel.js";
import { ComputerService } from "../packages/hub/src/computer/computer-service.js";
import { ComputerSurfaceRegistry } from "../packages/hub/src/computer/computer-surfaces.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";

const servers: LoopbackMcpServer[] = [];
const staleSteps = [
  [{action:"click",ref:"e3"},{action:"click",ref:"e2"},{action:"click",ref:"e4"},{action:"wait",text:"已完成",timeout_ms:500},{action:"get-text"}],
  [{action:"get-text"},{action:"click",ref:"e2"},{action:"wait",text:"已完成",timeout_ms:500},{action:"click",ref:"e4"},{action:"get-text"}],
];

it("rejects stale browser batches before executing any step in the model adapter", async () => {
  const {call, handler} = await setup("worker", ["kulo_browser"]);
  for(const steps of staleSteps) {
    const reply = await call("kulo_browser", {action:"batch",steps});
    expect(reply.result.isError).toBe(true);
    expect(JSON.stringify(reply.result)).toContain("fresh snapshot");
  }
  expect(handler).not.toHaveBeenCalled();
  await call("kulo_browser", {action:"batch",steps:[{action:"click",ref:"e3"},{action:"snapshot"}]});
  expect(handler).toHaveBeenCalledTimes(1);
});

it("keeps stale refs recoverable on older devices without invoking handoff", async () => {
  const env = makeEnvDescriptor({ id: "local", name: "Local", capabilities: ["agent-browser", "agent-browser-v2", "agent-desktop"] });
  const registry = new ComputerSurfaceRegistry({
    getEnvDescriptor: (id) => (id === env.id ? env : undefined),
    closeEnvSession: async () => {},
  });
  const execute = vi.fn(async (_envId: string, req: { tool: "browser" | "desktop"; action: string }) => ({
    tool: req.tool, action: req.action, platform: env.platform, ok: false as const,
    data: { handoffRequired: true }, error: { code: "REF_NOT_AUTHORIZED", message: "stale" },
  }));
  const service = new ComputerService({
    registry, isEnabled: () => true, listEnvs: () => [env], getEnvDescriptor: (id) => (id === env.id ? env : undefined),
    localEnvId: env.id, getHubTrustMode: () => "sandboxed", getTopicTargetDeviceId: async () => undefined,
    requestComputerUse: execute as never, markTicketDeviceStateTouched: async () => {}, redact: (s) => s,
  });
  const kernel = createCapabilityKernel({
    computer: {
      execute: (tool, args, c) => service.execute(tool, args, {
        scope: c.scope ?? "worker", topicId: c.topicId ?? "root", ticketId: c.ticketId,
        workerDefaultEnvId: c.envId, actorId: `ticket:${c.ticketId ?? "T1"}`,
      }),
    },
  });
  const context = { scope: "worker" as const, topicId: "root", envId: "local", ticketId: "T1" };
  const cmd = { action: "click", ref: "e3" };
  try {
    const retry = await kernel.browser(context, cmd);
    expect(retry).toMatchObject({ ok: false, observationRequired: true, error: { code: "REF_NOT_AUTHORIZED" } });
    expect(JSON.stringify(retry)).not.toContain("handoffRequired");
    for (const steps of staleSteps)
      await expect(kernel.browser(context, { action: "batch", steps })).rejects.toThrow(/fresh snapshot/);
    expect(execute).toHaveBeenCalledTimes(1);
  } finally {
    await registry.closeAll(false);
  }
});

const names = EXTERNAL_AGENT_MCP_TOOL_NAMES.filter(n => !["kulo_memory_ingest", "kulo_agents", "kulo_collab_call", "kulo_request_collaboration"].includes(n));
afterEach(async () => { await Promise.all(servers.splice(0).map(s => s.close())); });

async function setup(role: "main" | "member" | "worker" | "readOnly", enabledTools?: readonly string[]) {
  const handler = vi.fn(async () => ({ ok: true }));
  const onCorrection = vi.fn();
  const base = { runId: "run", taskId: "task", runEpoch: 1, cwd: ".", handler, onCorrection };
  const mcp = role === "main" || role === "member"
    ? await startMainBrainMcp({ ...base, enabledTools, scopedChat: role === "member", conversationId: 1, turnToken: "fixture" })
    : await startExternalAgentMcp({ ...base, enabledTools: enabledTools ?? EXTERNAL_AGENT_MCP_TOOL_NAMES, allowSubagents: false, readOnly: role === "readOnly" });
  servers.push(mcp);
  let id = 0;
  const rpc = async (method: string, params: unknown) => {
    const response = await fetch(mcp.server.url, {
      method: "POST", headers: { Authorization: mcp.server.headers[0]!.value, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    });
    return response.json() as Promise<{ result: {
      instructions: string; content: Array<{ text: string }>; isError?: boolean; structuredContent?: { code: string };
      tools: Array<{ name: string; inputSchema: SchemaField; annotations: { readOnlyHint?: boolean } }>;
    }; error?: { code: number } }>;
  };
  const tools = (await rpc("tools/list", {})).result.tools;
  const call = (name: string, args: unknown) => rpc("tools/call", { name, arguments: args });
  return { mcp, tools, handler, onCorrection, call, rpc };
}

function checkFields(s: SchemaField) {
  for (const k of s.required ?? []) expect(Object.hasOwn(s.properties!, k), k).toBe(true);
  for (const [key, field] of Object.entries(s.properties ?? {})) {
    // An invalid value for each property must name the *declared* field, including nested arrays.
    expect(schemaIssue({ [key]: null }, { ...s, required: [] }, true)).toContain("arguments." + key);
    checkFields(field);
  }
  if (s.items) checkFields(s.items);
}

describe("Kulo model-facing tool contracts", () => {
  it("enables only the attached Kulo MCP tools alongside Pi's read-only built-ins", () => {
    const input = { probe: false, noLocalClient: false, readOnly: true, agentDir: ".", sessionDir: ".",
      mcpServerNames: ["kulo-task", "other"] };
    const args = buildPiLaunchArgs(input);
    expect(args).toContain("builtin:mcp");
    expect(args[args.indexOf("--tools") + 1]).toBe("read,grep,find,ls,mcp__kulo_task__*");
    const bare = buildPiLaunchArgs({ ...input, mcpServerNames: [] });
    expect(bare).not.toContain("builtin:mcp");
    expect(bare[bare.indexOf("--tools") + 1]).toBe("read,grep,find,ls");
    expect(buildPiLaunchArgs({ ...input, probe: true })).not.toContain("builtin:mcp");
    expect(buildPiLaunchArgs({ ...input, noLocalClient: true })).toContain("--no-builtin-tools");
  });

  for (const role of ["main", "member", "worker", "readOnly"] as const) {
    it(`returns useful errors locally across every enabled ${role} tool without exposing argument values`, async () => {
      const { tools, call, handler, onCorrection, mcp } = await setup(role);
      const main = role === "main" || role === "member";
      const contracts = main ? mainContracts : role === "readOnly" ? readOnlyWorkerContracts(workerContracts) : workerContracts;
      expect(tools.map(t => t.name)).toEqual(main ? MAIN_BRAIN_MCP_TOOL_NAMES
        : names.filter(name => role !== "readOnly" || name !== "kulo_artifact"));
      for (const { name, inputSchema: schema } of tools) {
        checkFields(schema);
        const contract = contracts[name]!;
        expect(contract, name).toBeDefined();
        for (const action of schema.properties!.action?.enum ?? []) {
          const rule = contract.actions?.[action];
          expect(rule, name + "." + action).toBeDefined();
          for (const key of [...rule?.required ?? [], ...rule?.only ?? []]) expect(schema.properties, name + "." + action).toHaveProperty(key);
        }
        const bad = { private_untrusted_key: "private_untrusted_value" };
        expect(mcp.localCorrection(name, bad)).toBe(true);
        const { result } = await call(name, bad);
        expect(result).toMatchObject({ isError: true, structuredContent: { tool: name, code: "invalid_arguments", side_effect: false } });
        expect(result.content[0]!.text).toContain(name);
        expect(result.content[0]!.text).toContain("Use ");
        expect(JSON.stringify(result)).not.toContain("private_untrusted");
      }
      expect(handler).not.toHaveBeenCalled();
      expect(onCorrection).toHaveBeenCalledTimes(tools.length);
      expect((await call("kulo_nonexistent", {})).error?.code).toBe(-32602);
      expect(mcp.localCorrection("kulo_nonexistent", {})).toBe(false);
      expect((await call("kulo_skill", { action: "read", id: "interactive-html" })).result.isError).toBeUndefined();
      expect(handler).toHaveBeenCalledOnce();
    });
  }

  it("only offers offline draft preview to an explicitly enabled, writable task", async () => {
    for (const role of ["main", "member", "readOnly", "worker"] as const) {
      const { tools, call, mcp, handler, rpc } = await setup(role, role === "worker" ? [] : ["kulo_artifact"]);
      expect(tools).toEqual([]);
      expect(mcp.callGuide()).not.toContain("kulo_artifact");
      expect((await rpc("initialize", {})).result.instructions).not.toContain("kulo_artifact");
      expect(mcp.localCorrection("kulo_artifact", {})).toBe(false);
      expect((await call("kulo_artifact", { action: "preview", path: "index.html" })).error?.code).toBe(-32602);
      expect(handler).not.toHaveBeenCalled();
    }
    const { tools, mcp, call, handler, rpc } = await setup("worker", ["kulo_artifact"]);
    const instructions = (await rpc("initialize", {})).result.instructions;
    expect(instructions).toContain("preview(path)");
    expect(instructions).not.toContain("No task tools enabled");
    expect(tools).toMatchObject([{ name: "kulo_artifact", annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: { additionalProperties: false, required: ["action", "path"], properties: {
        action: { type: "string", enum: ["preview"] }, path: { type: "string", minLength: 1, maxLength: 4096 },
        root: { type: "string", enum: ["cwd", "scratch"] },
        widths: { type: "array", minItems: 1, maxItems: 3, uniqueItems: true, items: { type: "integer", minimum: 240, maximum: 1920 } },
        motion: { type: "boolean" },
      } },
    }]);
    expect(Object.keys(tools[0]!.inputSchema.properties!).sort()).toEqual(["action", "motion", "path", "root", "widths"]);
    const guide = mcp.callGuide();
    for (const word of ["preview(path)", "relative", "html", "root", "cwd", "scratch", "widths", "240", "1920", "motion"]) expect(guide).toContain(word);
    expect((await call("kulo_artifact", { action: "preview", path: "作品/预览.htm" })).result.isError).toBeUndefined();
    expect(handler).toHaveBeenCalledOnce();
  });

  const preview = { action: "preview", path: "nested/index.html", widths: [1920, 240, 360], motion: true };
  it.each([
    { field: "shape", examples: [{}, { action: "preview" }, { path: "private.html" }, { ...preview, action: "publish" },
      { ...preview, motion: "false" }, { ...preview, extra: "private" }] },
    { field: "root", examples: ["/private", "..", "workspace", "scratchDir", "", null, false].map(root => ({ ...preview, root })) },
    { field: "path", examples: ["", "x".repeat(4092) + ".html", "private.txt", "private\n.html", "/private.html", "../private.html",
      "sub/../private.html", "C:\\private.html", "file:///private.html", "https://host/private.html", "//host/private.html"]
      .map(path => ({ ...preview, path })) },
    { field: "widths", examples: [[], [239], [1921], [360.1], [360, 360], [360, 480, 600, 720], ["360"]]
      .map(widths => ({ ...preview, widths })) },
  ])("corrects preview $field errors locally before a single dispatch", async ({ examples }) => {
    const { call, handler, onCorrection, mcp } = await setup("worker", ["kulo_artifact"]);
    for (const args of examples) {
      expect(mcp.localCorrection("kulo_artifact", args)).toBe(true);
      const { result } = await call("kulo_artifact", args);
      expect(result).toMatchObject({ isError: true, structuredContent: { code: "invalid_arguments", side_effect: false } });
      expect(result.content[0]!.text).toMatch(/Nothing executed/);
      expect(JSON.stringify(result)).not.toContain("private");
    }
    expect(onCorrection).toHaveBeenCalledTimes(examples.length);
    expect(handler).not.toHaveBeenCalled();
    expect((await call("kulo_artifact", preview)).result.isError).toBeUndefined();
    expect(handler).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: "kulo_artifact", args: preview }));
  });

  it("offers only scoped actions, including AGY and nested read-only operations", async () => {
    const { tools, call, mcp, handler } = await setup("readOnly");
    const schema = (name: string) => tools.find(t => t.name === name)!.inputSchema.properties!;
    expect(schema("kulo_skill").action!.enum).toEqual(["list", "read", "inspect"]);
    expect(schema("kulo_skill")).not.toHaveProperty("source");
    expect(schema("kulo_connection_use").operation!.enum).not.toContain("ssh");
    expect(schema("kulo_connection_use").method!.enum).toEqual(["GET", "HEAD"]);
    expect(schema("kulo_desktop").action!.enum).toEqual(["status", "devices", "snapshot", "close"]);
    expect(schema("kulo_browser").steps!.items!.properties!.action!.enum).not.toContain("click");
    expect(schema("kulo_browser").steps!.items!.properties).not.toHaveProperty("text");
    expect(schema("kulo_android").action!.enum).not.toContain("tap");
    expect(schema("kulo_android")).not.toHaveProperty("url");
    expect(schema("kulo_android")).toHaveProperty("package_name"); // notifications can filter by package
    const apps = (await call("kulo_android", { action: "open" })).result;
    expect(apps.content[0]!.text).toContain("listApps");
    expect(apps.content[0]!.text).not.toMatch(/packageName|package_name/);
    const files = (await call("kulo_android", { action: "files", args_json: '{"operation":"read"}' })).result;
    expect(files.content[0]!.text).toContain("fileId");
    expect(files.content[0]!.text).not.toContain("export");
    expect(mcp.callGuide()).not.toMatch(/materialize|kulo_dispatch|sub_action/);
    for (const [name, args] of [
      ["kulo_skill", { action: "materialize", id: "a" }],
      ["kulo_living_summary", { action: "append", summary: "a" }],
      ["kulo_desktop", { action: "click", app: "A", ref: "@s1:e1" }],
      ["kulo_browser", { action: "batch", steps: [{ action: "snapshot" }, { action: "click", ref: "@e1" }] }],
      ["kulo_connection_use", { operation: "ssh", connection_id: "connection", command: "pwd" }],
      ["kulo_android", { action: "virtual_screen", args_json: '{"operation":"stop"}' }],
      ["kulo_android", { action: "open", package_name: "app.fixture" }],
    ] as const) {
      expect(mcp.localCorrection(name, args), name).toBe(false);
      const { result } = await call(name, args);
      expect(result.structuredContent?.code, name).toBe("unavailable_action");
      expect(result.content[0]!.text).not.toContain("Correct only");
    }
    const member = await setup("member");
    expect(member.mcp.callGuide()).not.toMatch(/\b(retain|recall|materialize|report_progress|environment)\b/);
    expect((await member.call("kulo_memory", { action: "retain", content: "x" })).result.structuredContent?.code).toBe("unavailable_action");
    expect(handler).not.toHaveBeenCalled();
    expect(member.handler).not.toHaveBeenCalled();
  });

  it("replays three changed oversized handoffs without submitting, then accepts a single self-run", async () => {
    const { mcp, tools, call, handler, onCorrection, rpc } = await setup("member", ["kulo_dispatch"]);
    const schema = tools[0]!.inputSchema;
    expect(schema.required ?? []).toEqual([]);
    expect(schema.properties).toMatchObject({
      goal: { minLength: 1, maxLength: 16_000 }, inline_wait_ms: { minimum: 0, maximum: 24_000 },
      context_entry_ids: { maxItems: 16, items: { minimum: 1 } }, scope: { maxLength: 4000 }, context_summary: { maxLength: 16_000 },
    });
    const instructions = (await rpc("initialize", {})).result.instructions;
    const guide = mcp.callGuide();
    for (const shape of [JSON.stringify(schema), guide, instructions]) expect(shape).not.toMatch(/member_id|assignment_versions/);
    for (const term of ["{}", "goal", "16000", "inline_wait_ms", "24000", "UTF-16", "code points", "context_entry_ids", "inline_wait_ms=0"])
      expect(guide).toContain(term);
    for (const actual of [90_572, 54_939, 47_255]) {
      const bad = { goal: "sensitive".padEnd(actual, "x"), inline_wait_ms: 90_000 };
      expect(mcp.localCorrection("kulo_dispatch", bad)).toBe(true);
      const { result } = await call("kulo_dispatch", bad);
      expect(result.structuredContent).toMatchObject({
        code: "invalid_arguments", side_effect: false, recovery: actual === 90_572 ? "correct_input" : "change_method",
        issues: [
          { path: "arguments.goal", kind: "too_long", actual, minimum: 1, maximum: 16000, unit: "UTF-16 units" },
          { path: "arguments.inline_wait_ms", kind: "range", actual: 90000, minimum: 0, maximum: 24000, unit: "ms" },
        ],
      });
      expect(JSON.stringify(result)).not.toContain("sensitive");
      for (const term of ["kulo_dispatch({})", "No task was created", "Omit inline_wait_ms", String(actual), "90000", "24000"])
        expect(result.content[0]!.text).toContain(term);
      if (actual !== 90_572) expect(result.content[0]!.text).toMatch(/^STOP rewriting/);
    }
    expect(onCorrection).toHaveBeenCalledTimes(3);
    for (const legacy of [{ member_id: "sensitive" }, { assignment_versions: [123456] }]) {
      const { result } = await call("kulo_dispatch", legacy);
      expect(result.structuredContent).toMatchObject({ side_effect: false });
      expect(JSON.stringify(result)).not.toMatch(/member_id|assignment_versions|sensitive|123456/);
    }
    expect(handler).not.toHaveBeenCalled();
    expect((await call("kulo_dispatch", {})).result.isError).toBeUndefined();
    expect(handler).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: "kulo_dispatch", args: {} }));
  });

  it("counts UTF-16 units, bytes, page sizes and nested items without disclosing supplied fields", async () => {
    const { call, handler, tools, mcp } = await setup("main");
    const present = tools.find(t => t.name === "kulo_present")!.inputSchema.properties!;
    expect(present.actions).toMatchObject({ maxItems: 12, items: { properties: { fields_json: { maxLength: 16_384 } } } });
    expect(present.limit).toMatchObject({ minimum: 1, maximum: 131_072 });
    const guide = mcp.callGuide();
    for (const term of ["omit limit", "nextOffset", "fields_json", "16384", "120000", "65536", "30000", "8000", "UTF-8 bytes", "mode=phrase", "256"])
      expect(guide).toContain(term);
    const zh = "中".repeat(15_998);
    const valid = [
      { goal: zh + "文", inline_wait_ms: 0 },
      { goal: zh + "🪿", inline_wait_ms: 24_000, context_entry_ids: Array.from({ length: 16 }, (_, i) => i + 1) },
    ];
    for (const args of valid) expect((await call("kulo_dispatch", args)).result.isError).toBeUndefined();
    handler.mockClear();
    const bad = (await call("kulo_dispatch", {
      goal: zh + "🪿文", inline_wait_ms: 24_001, context_entry_ids: Array(17).fill(1), scope: "x".repeat(4001),
    })).result;
    expect(bad.structuredContent).toMatchObject({ issues: expect.arrayContaining([
      expect.objectContaining({ actual: 16_001, maximum: 16_000 }),
      expect.objectContaining({ actual: 24_001, maximum: 24_000 }),
      expect.objectContaining({ actual: 17, maximum: 16 }), expect.objectContaining({ actual: 4001, maximum: 4000 }),
    ]) });
    const nested = (await call("kulo_present", {
      action: "ui_show", title: "sensitive", spec_json: "{}", actions: [{
        id: "sensitive", kind: "sensitive", fields_json: "x".repeat(16_385), sensitive_key: true,
      }],
    })).result;
    expect(nested.structuredContent).toMatchObject({ issues: expect.arrayContaining([
      expect.objectContaining({ path: "arguments.actions[0].label", kind: "missing" }),
      expect.objectContaining({ path: "arguments.actions[0].kind", kind: "enum" }),
      expect.objectContaining({ path: "arguments.actions[0].fields_json", actual: 16_385 }),
      expect.objectContaining({ path: "arguments.actions[0]", kind: "unknown" }),
    ]) });
    const unknown = (await call("kulo_present", { action: "sensitive", sensitive_key: true })).result;
    expect(unknown.structuredContent).toMatchObject({ issues: [{ path: "arguments.action", kind: "enum" }, { kind: "unknown" }] });
    expect(JSON.stringify([unknown, nested])).not.toContain("sensitive");
    const bytes = (await call("kulo_batch_read", { code: "中".repeat(6000) })).result;
    expect(bytes.structuredContent).toMatchObject({ issues: [{ unit: "UTF-8 bytes", actual: 18000, maximum: 16384 }] });
    const page = { action: "inspect_asset", asset_id: "authorized" };
    const limit = (await call("kulo_present", { ...page, limit: 131_073 })).result;
    expect(limit.structuredContent).toMatchObject({ issues: [{ actual: 131_073, minimum: 1, maximum: 131_072, unit: "UTF-16 units" }] });
    expect(limit.content[0]!.text).toContain("offset=nextOffset");
    expect(handler).not.toHaveBeenCalled();
    for (const args of [page, { ...page, offset: 12000, limit: 24_000 }])
      expect((await call("kulo_present", args)).result.isError).toBeUndefined();
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("scopes recovery to the actual operation and requires a new method only on repeated size errors", async () => {
    const { call, handler } = await setup("main", ["kulo_present", "kulo_messages", "kulo_schedule", "kulo_skill"]);
    const read = (await call("kulo_skill", { name: "sensitive" })).result;
    expect(read.content[0]!.text).toContain('{"action":"read","id":"<skill-id>"}');
    expect(JSON.stringify(read)).not.toContain("sensitive");
    const image = { action: "generate_image", operation_id: "sensitive" };
    for (const [name, args, field, max, method] of [
      ["kulo_present", { action: "diagram", title: "a", fallback_text: "b" }, "svg", 120_000, "explain the limit"],
      ["kulo_present", { action: "ui_show", title: "a" }, "spec_json", 65_536, "explain the limit"],
      ["kulo_present", image, "prompt", 16_000, "Keep operation_id"],
      ["kulo_messages", { action: "spark_propose_draft" }, "body", 8_000, "Do not truncate"],
      ["kulo_schedule", { action: "plan_create" }, "plan_json", 30_000, "Do not truncate"],
    ] as const) {
      for (const n of [2, 1]) {
        const { result } = await call(name, { ...args, [field]: "sensitive".padEnd(max + n, "x") });
        expect(result.structuredContent).toMatchObject({ action: args.action, side_effect: false,
          recovery: n === 2 ? "correct_input" : "change_method", issues: [{ path: "arguments." + field, maximum: max, actual: max + n }] });
        expect(result.content[0]!.text).toContain(method);
        expect(JSON.stringify(result)).not.toMatch(/sensitive|kulo_dispatch/);
      }
    }
    const different = await call("kulo_present", { ...image, operation_id: "other", prompt: "x".repeat(16_001) });
    expect(different.result.structuredContent).toMatchObject({ recovery: "correct_input" });
    expect(handler).not.toHaveBeenCalled();
    expect((await call("kulo_present", { ...image, prompt: "short prompt" })).result.isError).toBeUndefined();
    expect(handler).toHaveBeenCalledOnce();
    const fresh = await call("kulo_present", { ...image, prompt: "x".repeat(16_001) });
    expect(fresh.result.structuredContent).toMatchObject({ recovery: "correct_input" });
  });

  it("keeps prior-chat lookups and coordination off the assigned member's MCP surface", async () => {
    const child = await setup("worker", ["kulo_context_recall"]);
    expect(child.tools.map(t => t.name)).toEqual(["kulo_context_recall"]);
    const bad = (await child.call("kulo_context_recall", { action: "history_search", query: "sensitive" })).result;
    expect(bad.structuredContent).toMatchObject({ side_effect: false });
    const instructions = (await child.rpc("initialize", {})).result.instructions;
    expect(instructions).not.toContain("kulo_context_recall {}");
    expect(JSON.stringify([bad, child.tools, child.mcp.callGuide(), instructions])).not.toMatch(/history_|sensitive|kulo_work|kulo_context\b|delegate/);
    expect(child.mcp.localCorrection("kulo_work", {})).toBe(false);
    expect((await child.call("kulo_context", { action: "history_search", query: "a" })).error?.code).toBe(-32602);
    expect(child.handler).not.toHaveBeenCalled();
    expect((await child.call("kulo_context_recall", { query: "authorized" })).result.isError).toBeUndefined();
    expect(child.handler).toHaveBeenCalledOnce();

    const own = await setup("worker", ["kulo_context", "kulo_work"]);
    const guide = own.mcp.callGuide();
    expect(guide).toContain("delegate(member_id,goal)");
    expect(guide).toContain("history_read(ref)");
    expect(guide).not.toMatch(/kulo_dispatch|kulo_context_recall/);
    const delegate = { action: "delegate", member_id: "id", goal: "do work" };
    for (const [name, args] of [
      ["kulo_context", { action: "recall", query: "a", ref: "b" }],
      ["kulo_context", { action: "history_read", ref: "a", limit: 131_073 }],
      ["kulo_work", { action: "wait", task_id: "a" }],
      ["kulo_work", { action: "revise", task_id: "a" }],
      ["kulo_work", { ...delegate, context_summary: "x".repeat(16_001), attachments: Array(17).fill("a") }],
    ] as const) {
      const rejected = (await own.call(name, args)).result;
      expect(rejected.structuredContent).toMatchObject({ side_effect: false });
      expect(JSON.stringify(rejected)).not.toContain("kulo_dispatch");
    }
    expect(own.handler).not.toHaveBeenCalled();
    for (const [name, args] of [
      ["kulo_context", { action: "history_read", ref: "a", limit: 6000, offset: 0 }],
      ["kulo_work", { action: "members" }], ["kulo_work", { action: "wait" }],
      ["kulo_work", { ...delegate, context_summary: "x".repeat(16_000), attachments: ["a"], assignment_versions: [1] }],
      ["kulo_work", { action: "status" }], ["kulo_work", { action: "inspect", task_id: "a", asset_id: "b", limit: 24000 }],
      ["kulo_work", { action: "revise", task_id: "a", feedback: "fix" }],
      ["kulo_work", { action: "accept", task_id: "a", feedback: "ok" }],
    ] as const) expect((await own.call(name, args)).result.isError).toBeUndefined();
    expect(own.handler).toHaveBeenCalledTimes(8);
  });

  it("keeps managed result inputs scoped to prepare and delegate on the coordinator's MCP", async () => {
    const { call, handler } = await setup("readOnly", ["kulo_work"]);
    const inputs = ["result_" + "a".repeat(64)];
    for (const args of [
      { action: "prepare" }, { action: "prepare", inputs, path: "x" },
      { action: "prepare", inputs: Array(17).fill(inputs[0]) }, { action: "status", inputs },
    ]) expect((await call("kulo_work", args)).result.structuredContent).toMatchObject({ side_effect: false });
    expect(handler).not.toHaveBeenCalled();
    for (const args of [
      { action: "prepare", inputs }, { action: "delegate", member_id: "tester", goal: "verify", inputs },
    ]) expect((await call("kulo_work", args)).result.isError).toBeUndefined();
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("accepts each skill, history, web and presentation action after rejecting missing fields", async () => {
    const { tools, call, handler } = await setup("main");
    const missingId = (await call("kulo_skill", { action: "read" })).result.content[0]!.text;
    expect(missingId).toContain('{"action":"read","id":"<skill-id>"}');
    expect(missingId).not.toContain('"action":"list"');
    const invalidScope = (await call("kulo_skill", { action: "list", scope: "unknown" })).result.content[0]!.text;
    expect(invalidScope).not.toContain('"action":"read"');
    const id = { id: "fixture" }, media = { operation_id: "op1", prompt: "test" };
    const ui = { title: "Test", spec_json: "{}" };
    const samples: Record<string, Record<string, Record<string, unknown>>> = {
      kulo_skill: { list: {}, read: id, inspect: id, materialize: id, import: { source: "fixture" },
        enable: id, disable: id, update: id, rollback: id, remove: id },
      kulo_memory: { history_recent: {}, history_search: { query: "test" }, history_read: { ref: "1".repeat(40) },
        recall: { after: "2026-01-01" }, retain: { content: "note" } },
      kulo_web: { search: { query: "fixture" }, fetch: { url: "https://example.org" } },
      kulo_present: { ui_show: ui, ui_update: { ...ui, card_id: "card", revision: 1 },
        diagram: { title: "Diagram", svg: "<svg/>", fallback_text: "Diagram" }, inspect_asset: { asset_id: "a" },
        publish_asset: { asset_id: "a" }, synthesize_speech: { text: "test" }, generate_image: media,
        generate_video: media, media_status: {}, report_progress: { text: "checked", evidence: "sample" } },
    };
    for (const [name, actions] of Object.entries(samples)) {
      const values = tools.find(t => t.name === name)!.inputSchema.properties!.action!.enum!;
      expect(Object.keys(actions).sort()).toEqual([...values].sort());
      for (const [action, fields] of Object.entries(actions)) {
        handler.mockClear();
        for (const key of mainContracts[name]!.actions![action]!.required ?? []) {
          const copy = { ...fields };
          delete copy[key];
          const rejected = (await call(name, { action, ...copy })).result;
          expect(rejected.isError, name + "." + action).toBe(true);
          expect(rejected.content[0]!.text).toContain(key);
        }
        expect(handler).not.toHaveBeenCalled();
        expect((await call(name, { action, ...fields })).result.isError, action).toBeUndefined();
        expect(handler).toHaveBeenCalledOnce();
      }
    }
  });

  it("corrects batch input, receipt IDs, worker reports and task metadata without redoing the task", async () => {
    const main = await setup("main"), worker = await setup("worker");
    const summary = { state: "ready", summary: "checked" };
    for (const [server, name, bad, good] of [
      [main, "kulo_batch_read", { code: " " }, { code: "return 42", sources: [] }],
      [main, "kulo_tool_output_read", { path: "fixture.txt" }, { archive_id: "receipt" }],
      [worker, "kulo_tool_output_read", { start_line: 2 }, { tool_call_id: "receipt", start_line: 2 }],
      [worker, "kulo_task_context", { id: "wrong" }, {}],
      [worker, "kulo_task_report", { ...summary, files: [{ name: "a" }] }, { ...summary, files: [{ path: "a" }] }],
      [worker, "kulo_task_report", { ...summary, proposed_facts: [{}] }, { ...summary, proposed_facts: [{ content: "fact" }] }],
      [worker, "kulo_child_task", { id: "ticket" }, { task_id: "ticket" }],
      [worker, "kulo_memory_recall", { query: " " }, { query: "test" }],
      [worker, "kulo_living_summary", { action: "append" }, { action: "append", summary: "one" }],
      [worker, "kulo_living_summary", { action: "update" }, { action: "update", summary: "two" }],
      [worker, "kulo_living_summary", { action: "read", summary: "two" }, { action: "read" }],
    ] as const) {
      server.handler.mockClear();
      const before = await server.call(name, bad);
      expect(before.result.structuredContent, name).toMatchObject({ code: "invalid_arguments", side_effect: false });
      expect(server.handler).not.toHaveBeenCalled();
      expect((await server.call(name, good)).result.isError, name).toBeUndefined();
      expect(server.handler).toHaveBeenCalledOnce();
    }
  });

  it("retains the authenticated AGY envelope and the approval of valid worker calls", async () => {
    const { mcp: chat } = await setup("main");
    const rawInput = { ServerName: "kulo-brain", ToolName: "kulo_skill", Arguments: { name: "fixture" } };
    const opts = [{ kind: "allow_once", id: "once", label: "Once" }, { kind: "reject_once", id: "deny", label: "Deny" }];
    const req = { kind: "antigravity", posture: "isolated_brain", cwd: ".", choices: opts, toolKind: "execute",
      title: "MCP Tool kulo_skill", toolName: "call_mcp_tool", rawInput, enabledMcpTools: ["kulo_skill"], localCorrection: chat.localCorrection } as const;
    expect(decideMainBrainPermission(req)).toMatchObject({ allow: true, choiceId: "once", reason: "Kulo MCP input correction" });
    for (const override of [{ enabledMcpTools: [] }, { rawInput: { ...rawInput, ServerName: "other" } },
      { rawInput: { ...rawInput, Arguments: { command: "pwd" } } }, { rawInput: { ...rawInput, Arguments: null } },
      { choices: [...opts, opts[0]!] }, { locations: ["/tmp"] }, { toolKind: "edit" }]) {
      expect(decideMainBrainPermission({ ...req, ...override })).toMatchObject({ allow: false, hardRedline: true });
    }
    const { mcp } = await setup("worker");
    const run = { kind: "antigravity", state: "running", permissions: [] } as unknown as ExternalAgentRun;
    const live = { perms: new Map(), questions: new Map() };
    const { permission } = inputHandlers(live, run, undefined, s => s, vi.fn(), ".", mcp);
    const ask = (id: string, args: object) => permission(id, req.title, opts, req.toolName, { toolKind: req.toolKind,
      rawInput: { ...rawInput, ServerName: "kulo-task", Arguments: args } });
    expect(await ask("mistake", rawInput.Arguments)).toBe("once");
    expect(run.permissions).toHaveLength(0);
    const pending = ask("corrected", { action: "read", id: "fixture" });
    expect(run.permissions).toHaveLength(1);
    live.perms.get("corrected").resolve("deny");
    expect(await pending).toBe("deny");
  });

  it("keeps routine coordination calls in the granted worker scope, while native and external requests still wait", async () => {
    const { mcp } = await setup("readOnly", ["kulo_work","kulo_task_context","kulo_task_report","kulo_skill","kulo_context"]);
    const run = { kind: "antigravity", state: "running", permissions: [] } as unknown as ExternalAgentRun;
    const live = { perms: new Map(), questions: new Map() };
    const opts = [{ kind: "allow_once", id: "once", label: "Once" }, { kind: "reject_once", id: "deny", label: "Deny" }];
    const ask = (endpoint:LoopbackMcpServer, name:string, args:object, server="kulo-task") =>
      inputHandlers(live, run, undefined, s => s, vi.fn(), ".", endpoint)
        .permission("op", "MCP Tool " + name, opts, "call_mcp_tool", { toolKind:"execute",
          rawInput: { ServerName:server,ToolName:name,Arguments:args } });
    for (const [name,args] of [
      ["kulo_task_context", {}], ["kulo_skill", {action:"read",id:"interactive-html"}],
      ["kulo_work", {action:"members"}], ["kulo_work", {action:"delegate", member_id:"agent", goal:"检查结果"}],
      ["kulo_work", {action:"wait"}], ["kulo_task_report", {state:"ready",summary:"已验收"}],
    ] as const) {
      const answer=ask(mcp,name,args);
      expect(live.perms.size, name).toBe(0);
      expect(await answer).toBe("once");
    }
    const limited = await setup("readOnly", ["kulo_task_context"]);
    for(const [endpoint,name,args,server] of [
      [limited.mcp,"kulo_work",{action:"members"}], [mcp,"kulo_work",{action:"members"},"another-server"],
      [mcp,"kulo_task_report",{state:"ready",summary:"test",files:[{path:"outside"}]}],
      [mcp,"kulo_work",{action:"members",command:"pwd"}],
    ] as const) {
      const answer=ask(endpoint,name,args,server);
      expect(live.perms.size).toBe(1);
      live.perms.get("op").resolve("deny");
      live.perms.clear();
      expect(await answer).toBe("deny");
    }
  });

  it("only selects a one-time AGY preview permission at the enabled task endpoint", async () => {
    const { mcp } = await setup("worker", ["kulo_artifact"]);
    const limited = await setup("readOnly", ["kulo_artifact"]);
    const run = { kind: "antigravity", state: "running", permissions: [] } as unknown as ExternalAgentRun;
    const live = { perms: new Map(), questions: new Map() };
    const choices = [{ kind: "allow_once", id: "once", label: "Once" }, { kind: "reject_once", id: "deny", label: "Deny" }];
    const ask = (endpoint: LoopbackMcpServer, input: object, server = "kulo-task", options = choices) =>
      inputHandlers(live, run, undefined, s => s, vi.fn(), ".", endpoint)
        .permission("preview", "MCP Tool kulo_artifact", options, "call_mcp_tool", { toolKind: "execute",
          rawInput: { ServerName: server, ToolName: "kulo_artifact", Arguments: input } });
    for (const input of [{ action: "preview" }, preview]) {
      const request = ask(mcp, input);
      expect(live.perms.size).toBe(0);
      expect(await request).toBe("once");
    }
    const reject = async (request: Promise<string>) => {
      expect(live.perms.size).toBe(1);
      live.perms.get("preview").resolve("deny");
      live.perms.clear();
      expect(await request).toBe("deny");
    };
    await reject(ask(limited.mcp, preview));
    await reject(ask(mcp, preview, "another-server"));
    await reject(ask(mcp, { ...preview, command: "other" }));
    await reject(ask(mcp, preview, "kulo-task", [{ ...choices[0]!, kind: "allow_always" }, choices[1]!]));
    await mcp.close();
    await reject(ask(mcp, preview));
  });

  it("does not replay partial failures or mislabel them as input rejections", async () => {
    const { handler, call, onCorrection } = await setup("worker");
    handler.mockRejectedValueOnce(new Error("Unknown delivery state"));
    const { result } = await call("kulo_task_report", { state: "ready", summary: "fixture" });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(result.content[0]!.text).not.toMatch(/nothing executed|retry/i);
    expect(handler).toHaveBeenCalledOnce();
    expect(onCorrection).not.toHaveBeenCalled();
  });
});
