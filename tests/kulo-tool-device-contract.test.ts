import { describe, expect, it, vi } from "vitest";
import { ANDROID_TOOL_CATALOG, mergeAndroidToolArgs } from "@kulo/protocol";
import {
  EXTERNAL_AGENT_MCP_TOOLS, MAIN_BRAIN_MCP_TOOLS, startExternalAgentMcp, startMainBrainMcp, validateMainBrainToolArguments,
} from "../packages/env/src/loopback-mcp-server.js";
import { deviceContracts } from "../packages/env/src/mcp-device-contract.js";
import { actionIssue } from "../packages/env/src/mcp-action-contract.js";

const browser = "kulo_browser", desktop = "kulo_desktop", android = "kulo_android";
const life = "kulo_life", connections = "kulo_connections", workerUse = "kulo_connection_use";
const json = JSON.stringify;
const connection = { connection_id: "C-1", operation: "mcp" };

describe("Kulo device input contracts", () => {
  it("declares every advertised device action and references only fields available on that tool", () => {
    for (const [name, contract] of Object.entries(deviceContracts)) {
      const def = [...MAIN_BRAIN_MCP_TOOLS, ...EXTERNAL_AGENT_MCP_TOOLS].find(t => t.name === name)!;
      const props = def.inputSchema.properties!;
      expect(Object.keys(contract.actions ?? {}).sort(), name).toEqual([...(props.action?.enum ?? [])].sort());
      for (const [action, rule] of Object.entries(contract.actions ?? {})) {
        for (const key of [...rule.required ?? [], ...rule.only ?? []]) expect(props, name + "." + action).toHaveProperty(key);
      }
    }
  });

  it("validates the accepted shortcut or args_json form for every Android action without changing the input", () => {
    const samples: Record<string, Record<string, unknown>> = {
      capabilities: {}, screen: { stage_for_user: true }, tap: { ref: "s1:2" }, type: { ref: "s1:3", text: "hello" },
      scroll: { ref: "s1", direction: "down" }, key: { args_json: json({ key: "back" }) },
      open: { package_name: "app.example" }, handoff: { reason: "Login", args_json: json({ kind: "login" }) },
      shell: { command: "pwd" }, virtual_screen: { args_json: json({ operation: "status" }) }, notifications: { query: "weather" },
      files: { args_json: json({ operation: "list", grantId: "g" }) },
    };
    const fixture = MAIN_BRAIN_MCP_TOOLS.find(t => t.name === android)!;
    expect(validateMainBrainToolArguments(android, { action: "list_devices" })).toBe(true);
    for (const { action } of ANDROID_TOOL_CATALOG) {
      expect(samples).toHaveProperty(action);
      const args = Object.freeze({ action, ...samples[action] });
      expect(validateMainBrainToolArguments(android, args), action).toBe(true);
      expect(actionIssue(deviceContracts[android]!, args, fixture.inputSchema), action).toBeUndefined();
    }
    const detail = Object.freeze({ screen: "s1", id: 2 });
    expect(mergeAndroidToolArgs("tap", { ref: "s1:2" }, detail)).toEqual(detail);
    expect(mergeAndroidToolArgs("tap", { ref: "s1:3" }, detail)).toBeUndefined();
    expect(mergeAndroidToolArgs("screen", { stage_for_user: true }, {})).toEqual({ image: true, marks: false });
  });

  it("accepts an executable argument shape for each computer, health and connection action", () => {
    const bInput = { ref: "@e1", text: "abc" };
    const dRef = { app: "Notes", ref: "@s1:e1" };
    const fixtures: Record<string, Record<string, Record<string, unknown>>> = {
      [browser]: {
        status: {}, devices: {}, open: { url: "https://example.com" }, snapshot: { snapshot_mode: "compact" }, "get-url": {}, "get-text": {},
        click: { ref: "e2", snapshot: true }, fill: bInput, type: bInput, "set-value": bInput,
        press: { key: "Enter" }, select: { ref: "@e1", values: ["a"] }, hover: { ref: "@e1" },
        upload: { ref: "@e1", files: ["report.pdf"] }, tabs: { tab_op: "list" },
        screenshot: { full_page: false }, click_xy: { x: 100, y: 200, button: "left" },
        read_all: { rowRole: "row", fields: [{ key: "title", value: "text" }] },
        scroll: { direction: "down" }, wait: { text: "Done", timeout_ms: 1000 }, back: {}, forward: {},
        batch: { steps: [{ action: "snapshot", mode: "interactive" }] }, close: {}, request_user: { reason: "Login" },
      },
      [desktop]: {
        status: {}, devices: {}, snapshot: { app: "Notes" }, click: dRef, type: { ...dRef, text: "abc" }, "set-value": { ...dRef, text: "" },
        scroll: { ...dRef, direction: "up" }, wait: { app: "Notes", text: "Ready" }, close: {}, request_user: { reason: "Login" },
      },
      [life]: {
        health_status: {}, health_summary: { days: 7 }, health_sleep: {}, health_trends: { metric: "steps" },
        health_sleep_stages: { limit: 2 }, health_workouts: { activity_type: "walking" }, health_workout_detail: { workout_id: "w1" },
        health_timeseries: { metric: "hr_5m" }, health_profile_get: {}, health_baselines: {}, health_digest: { date: "2024-02-29" },
        health_training_logs: { days: 30 },
      },
      [connections]: {
        list: {}, use: { ...connection, sub_action: "list_tools" }, describe: { connection_id: "C-1", name: "Example", expected_revision: 1 },
        decide: { request_id: "R-1", decision: "reject" }, grant: { ticket_id: "T-1", connection_ids: ["C-1"] },
      },
    };
    for (const [name, actions] of Object.entries(fixtures)) {
      expect(Object.keys(actions).sort()).toEqual(Object.keys(deviceContracts[name]!.actions!).sort());
      for (const [action, args] of Object.entries(actions)) {
        expect(validateMainBrainToolArguments(name, { action, ...args }), name + "." + action).toBe(true);
      }
    }
  });

  it.each(["main", "worker"] as const)("rejects invalid %s calls locally, then allows exactly the corrected call", async role => {
    const handler = vi.fn(async () => ({ ok: true }));
    const base = { runId: "run", taskId: "task", runEpoch: 1, cwd: process.cwd(), handler };
    const mcp = role === "main"
      ? await startMainBrainMcp({ ...base, conversationId: 1, turnToken: "fixture", enabledTools: [browser, desktop, android, connections, life] })
      : await startExternalAgentMcp({ ...base, allowSubagents: false, enabledTools: [browser, desktop, android, connections, workerUse] });
    let id = 0;
    async function call(name: string, args: Record<string, unknown>) {
      const response = await fetch(mcp.server.url, {
        method: "POST", headers: { authorization: mcp.server.headers[0]!.value, "content-type": "application/json" },
        body: json({ id: ++id, jsonrpc: "2.0", method: "tools/call", params: { name, arguments: args } }),
      });
      return (await response.json() as { result: { isError?: boolean; content: { text: string }[] } }).result;
    }
    const use = role === "main" ? connections : workerUse;
    const usage = role === "main" ? { action: "use", sub_action: "call_tool" } : { action: "call_tool" };
    const common = role === "main" ? { action: "use", connection_id: "C-1" } : { connection_id: "C-1" };
    const invalid: [string, Record<string, unknown>, RegExp][] = [
      [browser, { action: "click", ref: "@s1:e9" }, /@e1/],
      [browser, { action: "open", url: "file:///private-marker" }, /HTTP/],
      [browser, { action: "wait", ref: "@e2", text: "private-marker" }, /exactly one/],
      [browser, { action: "batch", steps: [{ action: "click", ref: "private-marker" }] }, /steps\[0\]/],
      [browser, { action: "batch", steps: Array(4).fill({ action: "wait", ref: "e1" }) }, /15000/],
      [browser, { action: "batch", steps: [{ action: "type", ref: "e1", text: "猫".repeat(6800) }] }, /20000/],
      [desktop, { action: "click", ref: "@e1", app: "Notes" }, /@s1:e1/],
      [desktop, { action: "close", app: "Notes" }, /action:"close"/],
      [desktop, { action: "type", app: "Notes", ref: "@s1:e1", text: "猫".repeat(3400) }, /10,000/],
      [android, { action: "key", key: "home" }, /args_json.*back/],
      [android, { action: "scroll", direction: "down" }, /screen/],
      [android, { action: "tap", ref: "s1:2", args_json: '{"screen":"s1","id":3}' }, /conflicting/i],
      [android, { action: "screen", image: false, stage_for_user: true }, /stage_for_user/],
      [android, { action: "files", args_json: '{"operation":"read"}' }, /fileId/],
      [use, { ...common, operation: "http", path: "//private-marker" }, /relative path/],
      [use, { ...common, operation: "http", path: "/items", body: "private-marker" }, /GET/],
      [use, { ...connection, ...usage, params_json: '{"tool":"private-marker","arguments":[]}' }, /arguments/],
      [use, { ...connection, ...usage, params_json: '{"tool":"private-marker","arguments":{"__proto__":42}}' }, /params_json/],
    ];
    if (role === "main") invalid.push(
      [connections, { connection_id: "C-1", operation: "http", path: "/items" }, /explicit action/],
      [connections, { action: "grant", ticket_id: "T-1", connection_ids: [] }, /connection IDs/],
      [life, { action: "health_digest", date: "2026-02-29" }, /YYYY-MM-DD/],
      [life, { action: "health_sleep", days: 91 }, /90/],
    );
    try {
      for (const [name, args, hint] of invalid) {
        const result = await call(name, args);
        expect(result, name).toMatchObject({ isError: true, structuredContent: { side_effect: false } });
        expect(result.content[0]!.text).toMatch(hint);
        expect(json(result)).not.toContain("private-marker");
      }
      expect(handler).not.toHaveBeenCalled();
      const good: [string, Record<string, unknown>][] = [
        [browser, { action: "batch", steps: [{ action: "wait", ref: "@e1", timeout_ms: 1000 }, { action: "snapshot", mode: "compact" }] }],
        [browser, { action: "fill", ref: "@e1", text: "" }],
        [desktop, { action: "click", app: "Notes", ref: "@s1:e1" }],
        [android, { action: "key", args_json: '{"key":"back"}' }],
        [use, { ...connection, ...usage, params_json: '{"tool":"lookup","arguments":{}}' }],
      ];
      for (const [name, args] of good) expect((await call(name, args)).isError, name).toBeFalsy();
      expect(handler).toHaveBeenCalledTimes(good.length);
    } finally {
      await mcp.close();
    }
  });
});
