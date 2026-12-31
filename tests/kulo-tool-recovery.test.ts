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

const servers: LoopbackMcpServer[] = [];
const names = EXTERNAL_AGENT_MCP_TOOL_NAMES.filter(n => !["kulo_memory_ingest", "kulo_agents", "kulo_collab_call", "kulo_request_collaboration"].includes(n));
afterEach(async () => { await Promise.all(servers.splice(0).map(s => s.close())); });

async function setup(role: "main" | "member" | "worker" | "readOnly") {
  const handler = vi.fn(async () => ({ ok: true }));
  const onCorrection = vi.fn();
  const base = { runId: "run", taskId: "task", runEpoch: 1, cwd: ".", handler, onCorrection };
  const mcp = role === "main" || role === "member"
    ? await startMainBrainMcp({ ...base, scopedChat: role === "member", conversationId: 1, turnToken: "fixture" })
    : await startExternalAgentMcp({ ...base, enabledTools: EXTERNAL_AGENT_MCP_TOOL_NAMES, allowSubagents: false, readOnly: role === "readOnly" });
  servers.push(mcp);
  let id = 0;
  const rpc = async (method: string, params: unknown) => {
    const response = await fetch(mcp.server.url, {
      method: "POST", headers: { Authorization: mcp.server.headers[0]!.value, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    });
    return response.json() as Promise<{ result: {
      content: Array<{ text: string }>; isError?: boolean; structuredContent?: { code: string };
      tools: Array<{ name: string; inputSchema: SchemaField; annotations: { readOnlyHint?: boolean } }>;
    }; error?: { code: number } }>;
  };
  const tools = (await rpc("tools/list", {})).result.tools;
  const call = (name: string, args: unknown) => rpc("tools/call", { name, arguments: args });
  return { mcp, tools, handler, onCorrection, call };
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
      expect(tools.map(t => t.name)).toEqual(main ? MAIN_BRAIN_MCP_TOOL_NAMES : names);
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

  it("offers only scoped actions, including AGY and nested read-only operations", async () => {
    const { tools, call, mcp, handler } = await setup("readOnly");
    const schema = (name: string) => tools.find(t => t.name === name)!.inputSchema.properties!;
    expect(schema("kulo_skill").action!.enum).toEqual(["list", "read", "inspect"]);
    expect(schema("kulo_skill")).not.toHaveProperty("source");
    expect(schema("kulo_connection_use").operation!.enum).not.toContain("ssh");
    expect(schema("kulo_connection_use").method!.enum).toEqual(["GET", "HEAD"]);
    expect(schema("kulo_desktop").action!.enum).toEqual(["status", "snapshot", "close"]);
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
