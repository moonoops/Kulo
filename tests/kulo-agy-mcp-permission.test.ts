import { describe, expect, it } from "vitest";
import {
  decideMainBrainPermission, type MainBrainPermissionRequest,
} from "../packages/env/src/main-brain-permission-policy.js";

const once = { id: "approve", kind: "allow_once", label: "Allow once" };
const reject = { id: "reject", kind: "reject_once", label: "Deny" };
const always = { id: "remember", kind: "allow_always", label: "Always allow" };
const rawInput = {
  ServerName: "kulo-brain", ToolName: "kulo_dispatch",
  Arguments: { goal: "Review the sample", read_only: true, context_entry_ids: [12] },
};
const request: MainBrainPermissionRequest = {
  kind: "antigravity", posture: "isolated_brain", cwd: ".", choices: [always, reject, once],
  enabledMcpTools: ["kulo_dispatch"], title: "MCP Tool kulo_dispatch",
  toolKind: "execute", toolName: "call_mcp_tool", rawInput,
};

describe("Antigravity 1.6 structured MCP permission", () => {
  it("keeps local correction behind the same tool, caller and one-time permission checks", () => {
    for (const [tool, args] of [
      ["kulo_tasks", { action: "list" }],
      ["kulo_tasks", { action: "list", limit: 5 }],
      ["kulo_tasks", { action: "status", limit: 10 }],
      ["kulo_tasks", { action: "conversation", limit: 21 }],
      ["kulo_memory", { action: "history_recent", scope: "conversation", limit: 8 }],
      ["kulo_memory", { action: "history_read", ref: "a".repeat(40), scope: "conversation" }],
      ["kulo_tool_output_read", { file_path: "/tmp/output.txt", start_line: 1, end_line: 4 }],
      ["kulo_tool_output_read", { archive_id: "a", tool_call_id: "b" }],
      ["kulo_tool_output_read", {}],
      ["kulo_life", { action: "status" }],
      ["kulo_dispatch", { task: "review", scope: "summary", target_device: "laptop" }],
    ] as const) {
      const input = { ...rawInput, ToolName: tool, Arguments: args };
      const req = { ...request, title: `MCP Tool ${tool}`, enabledMcpTools: [tool], rawInput: input };
      expect(decideMainBrainPermission(req)).toMatchObject({
        allow: true, choiceId: once.id, reason: "Kulo MCP input correction",
      });
      for (const override of [
        { enabledMcpTools: [] }, { choices: [always, reject] }, { choices: [once, once, reject] },
        { rawInput: { ...input, ServerName: "foreign" } }, { title: "other" }, { toolKind: "edit" },
        { locations: ["/tmp/file"] }, { rawInput: { ...input, extra: "value" } },
        { rawInput: { ...input, Arguments: { ...args, command: "other" } } },
      ]) {
        expect(decideMainBrainPermission({ ...req, ...override })).toMatchObject({
          allow: false, choiceId: reject.id, hardRedline: true,
        });
      }
    }
  });

  it("never interprets mixed or privileged input as a local correction", () => {
    for (const [tool, args] of [
      ["kulo_tasks", { action: "list", task_id: "t" }],
      ["kulo_tasks", { action: "list", decision: "approve" }],
      ["kulo_tasks", { action: "list", permission_id: "id" }],
      ["kulo_memory", { action: "history_recent", scope: "personal" }],
      ["kulo_memory", { action: "history_recent", scope: "conversation", conversationId: 42 }],
      ["kulo_memory", { action: "history_recent", scope: "conversation", query: "other" }],
      ["kulo_tool_output_read", { file_path: "file", archive_id: "other" }],
      ["kulo_tool_output_read", { file_path: "file", tool_call_id: "other" }],
      ["kulo_tool_output_read", { file_path: "bad\0path" }],
      ["kulo_tool_output_read", { file_path: ["file"] }],
      ["kulo_tool_output_read", { file_path: "file", start_line: 5, end_line: 3 }],
      ["kulo_tool_output_read", { conversation_id: 1 }],
      ["kulo_tool_output_read", { tool_call_id: "a", archive_id: "b", max_bytes: 131073 }],
      ["kulo_life", { action: "status", params_json: "{}" }],
      ["kulo_dispatch", { task: "work", member_id: "other" }],
      ["kulo_dispatch", { goal: "work", member_id: "other" }],
      ["kulo_dispatch", { assignment_versions: [1] }],
      ["kulo_dispatch", { task: "work", goal: "other" }],
      ["kulo_dispatch", { task: "work", workspace_dir: "/tmp" }],
    ] as const) {
      expect(decideMainBrainPermission({
        ...request, enabledMcpTools: [tool], title: `MCP Tool ${tool}`,
        rawInput: { ...rawInput, ToolName: tool, Arguments: args },
      })).toMatchObject({ allow: false, hardRedline: true, choiceId: reject.id });
    }
  });

  it("selects a one-off grant for a tool advertised by this conversation", () => {
    for (const enabledMcpTools of [request.enabledMcpTools, undefined]) {
      expect(decideMainBrainPermission({ ...request, enabledMcpTools })).toMatchObject({
        allow: true, category: "kulo_tool", choiceId: once.id,
      });
    }
  });

  it("allows only safe missing-task lookup corrections to reach the local MCP hint", () => {
    const check = (args: Record<string, unknown>) => decideMainBrainPermission({
      ...request, enabledMcpTools: ["kulo_tasks"], title: "MCP Tool kulo_tasks",
      rawInput: { ...rawInput, ToolName: "kulo_tasks", Arguments: args },
    });
    for (const action of ["inspect", "diff"]) {
      expect(check({ action })).toMatchObject({ allow: true, choiceId: once.id });
      expect(check({ action, task_id: [] })).toMatchObject({ allow: false, hardRedline: true });
      expect(check({ action, command: "other" })).toMatchObject({ allow: false, hardRedline: true });
    }
    for (const action of ["steer", "apply", "stop", "approve_permission"]) {
      expect(check({ action })).toMatchObject({ allow: false, hardRedline: true });
    }
  });

  it("never infers approval from a title, a foreign server, or a wider grant", () => {
    const invalid: Partial<MainBrainPermissionRequest>[] = [
      { rawInput: { ...rawInput, Arguments: { ...rawInput.Arguments, agent: "checker" } } },
      { rawInput: { ...rawInput, Arguments: { ...rawInput.Arguments, model_id: "other" } } },
      { rawInput: undefined }, { rawInput: { ...rawInput, ServerName: "other" } },
      { rawInput: { ...rawInput, ToolName: "kulo_tasks" } },
      { rawInput: { ...rawInput, Arguments: { unknown: true } } },
      { rawInput: { ...rawInput, command: "other" } },
      { enabledMcpTools: [] }, { enabledMcpTools: ["kulo_memory"] },
      { title: "MCP Tool kulo_memory" }, { toolKind: "edit" },
      { locations: ["/tmp/file"] }, { choices: [always, reject] },
      { choices: [once, { ...always, id: once.id }, reject] },
      { title: "MCP Tool kulo_unknown", rawInput: { ...rawInput, ToolName: "kulo_unknown" },
        enabledMcpTools: ["kulo_unknown"] },
    ];
    for (const posture of ["isolated_brain", "federated_os"] as const) {
      for (const override of invalid) {
        expect(decideMainBrainPermission({ ...request, posture, trustMode: "trusted", ...override }))
          .toMatchObject({ allow: false, choiceId: reject.id, hardRedline: true });
      }
    }
  });

  it("caps a history search page without relaxing other argument or permission checks", () => {
    const check = (args: Record<string, unknown>) => decideMainBrainPermission({
      ...request, enabledMcpTools: ["kulo_memory"], title: "MCP Tool kulo_memory",
      rawInput: { ...rawInput, ToolName: "kulo_memory", Arguments: { action: "history_search", query: "trip", ...args } },
    });
    expect(check({ limit: 30, role: "user" })).toMatchObject({ allow: true, choiceId: once.id });
    expect(check({ query_text: "another clue" })).toMatchObject({ allow: true, choiceId: once.id });
    for (const args of [{ query: "" }, { since: "2025-07-01" }, { action: "recall", date: "2025-07-01" },
      { sort: "newest" }, { sort: "chronological", sort_by: "date" }, { offset: 5 }]) {
      expect(check(args)).toMatchObject({ allow: true, choiceId: once.id });
    }
    for (const args of [{ limit: 0 }, { limit: 20.5 }, { limit: "30" }, { limit: 30, command: "unexpected" },
      { action: "retain", date: "2025-07-01" }, { query: "", command: "unexpected" }, { since: { nested: true } },
      { action: "recall", limit: 30 }, { limit: 30, role: "system" },
      { query_text: 7 }, { query_text: "other", command: "no" }, { query_text: "other", action: "retain" },
      { sort_by: { expression: "date" } }, { sort_by: "date", action: "retain" }, { sort: "newest", command: "no" },
      { offset: -1 }, { offset: "5" }, { offset: 1, action: "retain" }]) {
      expect(check(args)).toMatchObject({ allow: false, hardRedline: true, choiceId: reject.id });
    }
  });

  it("only allows a local correction for an otherwise valid history read using a search limit", () => {
    const ref = "a".repeat(40);
    const check = (args: Record<string, unknown>, size = { limit: 272 } as Record<string, number>) => decideMainBrainPermission({
      ...request, enabledMcpTools: ["kulo_memory"], title: "MCP Tool kulo_memory",
      rawInput: { ...rawInput, ToolName: "kulo_memory", Arguments: { action: "history_read", ref, ...size, ...args } },
    });
    expect(check({ offset: 3 })).toMatchObject({ allow: true, choiceId: once.id });
    expect(check({ offset: 3 }, { length: 200 })).toMatchObject({ allow: true, choiceId: once.id });
    expect(check({}, { maxChars: 1 })).toMatchObject({ allow: true, choiceId: once.id });
    expect(check({ offset: 3 }, { maxChars: 6000 })).toMatchObject({ allow: true, choiceId: once.id });
    for (const extra of [{ ref: "bad" }, { maxChars: 0 }, { maxChars: 131073 }, { maxChars: 2.5 }, { maxChars: "5" },
      { offset: -1 }, { offset: Number.MAX_SAFE_INTEGER + 1 }, { action: "retain" }, { extra: true },
      { limit: 1 }, { length: 1 }, { max_chars: 1 }, { source_ref: ref }]) {
      expect(check(extra, { maxChars: 10 })).toMatchObject({ allow: false, hardRedline: true, choiceId: reject.id });
    }
    expect(check({}, { length: 131073 })).toMatchObject({ allow: false, choiceId: reject.id });
    expect(check({ length: 40 })).toMatchObject({ allow: false, choiceId: reject.id });
    for (const args of [{ ref: "other" }, { limit: -1 }, { limit: 131073 }, { command: "stop" },
      { action: "retain" }, { content: "not a read" }, { max_chars: 5 }, { offset: "1" }]) {
      expect(check(args)).toMatchObject({ allow: false, choiceId: reject.id });
    }
  });

  it("keeps native commands and other clients outside the wrapper", () => {
    for (const override of [{ kind: "hermes" as const }, { toolName: "run_command" }, { toolName: undefined }]) {
      expect(decideMainBrainPermission({ ...request, ...override })).toMatchObject({ allow: false, choiceId: reject.id });
    }
  });

  it("only offers a local hint for a single misnamed but well-formed source ref", () => {
    const ref = "b".repeat(40);
    const check = (args: Record<string, unknown>) => decideMainBrainPermission({
      ...request, enabledMcpTools: ["kulo_memory"], title: "MCP Tool kulo_memory",
      rawInput: { ...rawInput, ToolName: "kulo_memory", Arguments: { action: "history_read", ...args } },
    });
    for (const args of [{ id: ref }, { source_ref: ref, max_chars: 150 }]) {
      expect(check(args)).toMatchObject({ allow: true, choiceId: once.id });
    }
    for (const args of [{ id: "a" }, { id: ref, source_ref: ref }, { source_ref: ref, command: "no" }, { id: ref, action: "retain" }]) {
      expect(check(args)).toMatchObject({ allow: false, hardRedline: true, choiceId: reject.id });
    }
  });

  it("allows local missing-action hints for empty memory arguments or a plain read query only", () => {
    const check = (args: unknown, overrides: Partial<MainBrainPermissionRequest> = {}) => decideMainBrainPermission({
      ...request, enabledMcpTools: ["kulo_memory"], title: "MCP Tool kulo_memory",
      rawInput: { ...rawInput, ToolName: "kulo_memory", Arguments: args },
      ...overrides,
    });
    expect(check({})).toMatchObject({ allow: true, choiceId: once.id });
    for (const overrides of [{ enabledMcpTools: [] }, { choices: [always, reject] },
      { rawInput: { ServerName: "other", ToolName: "kulo_memory", Arguments: {} } }]) {
      expect(check({}, overrides)).toMatchObject({ allow: false, hardRedline: true, choiceId: reject.id });
    }
    expect(check({ query: "trip" })).toMatchObject({ allow: true, choiceId: once.id });
    expect(check({ query: "trip", after: "2025-01-01", before: "2025-06-01" })).toMatchObject({ allow: true, choiceId: once.id });
    for (const args of [null, undefined, [], "", { action: "" }, { content: "store" }, { query: "" },
      { query: "trip", after: "today" }, { query: "trip", content: "store" }, { query: "trip", limit: 21 }]) {
      expect(check(args)).toMatchObject({ allow: false, hardRedline: true, choiceId: reject.id });
    }
  });
});
