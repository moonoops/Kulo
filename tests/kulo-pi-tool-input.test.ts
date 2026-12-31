import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { HookApi, ToolExecutionResult, ToolHookCall } from "@earendil-works/pi-durable";
import { compile } from "@earendil-works/pi-schema";
import { formats } from "@earendil-works/pi-schema/formats";
import { describe, expect, it, vi } from "vitest";
import * as extensions from "../packages/hub/src/core/hub-extensions.js";
import { correctPiInput, isPiInputRejection } from "../packages/hub/src/pi-tool-input-correction.js";
import { createGlobalSettingsToolsExtension } from "../packages/hub/src/tools-agent-configuration.js";
import { createAssistantToolsExtension } from "../packages/hub/src/tools-assistant.js";
import { createSettingsTierExtension, isToolSurfaceAllowed, type ToolSurfaceRuntimeState } from "../packages/hub/src/tool-surface.js";
import { localBatchReads, toolOutputReadTool } from "../packages/hub/src/tools-history.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { allToolResults, createHubFixture, toolResultText, toolTurn } from "./helpers/hub-harness.js";
import { waitFor } from "./helpers/temp-env.js";

describe("built-in Pi input correction", () => {
  it("checks every installed tool's parameters, including deferred registrations and worker-only tools", async () => {
    const capture = vi.spyOn(extensions, "buildHubExtensions");
    try {
      await createHubFixture({ enableLocalEnv: true });
      const registry = capture.mock.results.at(-1);
      if (registry?.type !== "return") throw new Error("Missing Hub tool registry");
      const registrations = registry.value.allExtensions.flatMap(ext => ext.tools ?? []);
      expect(registrations.map(t => t.name)).toEqual(expect.arrayContaining(["kulo_dispatch", "kulo_report", "kulo_service", "kulo_settings_update"]));
      function fields(schema: unknown, path: string) {
        if (!schema || typeof schema !== "object") return;
        const { properties, required, items, ...other } = schema as Record<string, unknown>;
        if (Array.isArray(required)) for (const key of required) {
          expect(Object.hasOwn(properties ?? {}, key), path + "." + key).toBe(true);
        }
        if (properties && typeof properties === "object") for (const [k, v] of Object.entries(properties)) {
          expect(k.trim(), path).toBeTruthy();
          fields(v, path + "." + k);
        }
        if (items) fields(items, path + "[]");
        for (const variants of [other.anyOf, other.oneOf, other.allOf]) {
          if (Array.isArray(variants)) for (const branch of variants) fields(branch, path);
        }
      }
      for (const tool of registrations) {
        expect(tool.description.trim(), tool.name).toBeTruthy();
        fields(tool.parameters, tool.name);
        const validator = compile(tool.parameters, { formats, coerce: true, unresolvedRefs: "reject" });
        expect(validator.parse(null).ok, tool.name).toBe(false);
      }
    } finally {
      capture.mockRestore();
    }
  });

  it("keeps invalid arguments local to one call and gives the active declaration back in the same turn", async () => {
    const replies: string[] = [];
    const fx = await createHubFixture({
      enableLocalEnv: false,
      orchestrator: [
        toolTurn("kulo_history_search", { injected_field: "untrusted_value" }),
        req => {
          replies.push(toolResultText(allToolResults(req).at(-1)));
          return toolTurn("kulo_history_search", { query: "needle" });
        },
        req => {
          replies.push(toolResultText(allToolResults(req).at(-1)));
          return "finished";
        },
      ],
    });
    const result = await (await fx.hub.rootConversation.submit({ type: "input", content: "find needle" }, ctx)).wait(ctx);
    expect(result.status).toBe("done");
    expect(replies).toHaveLength(2);
    expect(replies[0]).toContain("Missing required: query");
    expect(replies[0]).toContain("query: string");
    expect(replies[0]).not.toMatch(/injected_field|untrusted_value|Received arguments/);
    expect(replies[1]).not.toContain("Invalid arguments");
  });

  it("lets a member correct a missing report field without sending a second ticket", async () => {
    const models = [{ id: "test-model" }, { id: "member-api" }];
    let feedback = "";
    const { hub } = await createHubFixture({
      enableLocalEnv: true, orchestrator: "received",
      config: { roles: {}, model: { subscriptionModels: { openai: models } } },
      scripted: { models },
      worker: [
        toolTurn("kulo_report", { state: "ready" }),
        req => {
          feedback = toolResultText(allToolResults(req).at(-1));
          return toolTurn("kulo_report", { state: "ready", summary: "checked" });
        },
      ],
    });
    const member = await hub.collaboration.saveAgent({
      name: "Reviewer", instructions: "Check the inputs.", memory: "",
      assistant: { defaultProvider: "openai", defaultModel: "member-api", thinkingLevel: "off" },
    });
    const card = await hub.dispatchTicket({ commandId: "check-input", title: "review", scope: "text", goal: "check", memberId: member.id });
    const ticket = await waitFor(async () => {
      const t = (await hub.harness.snapshot(KuloStateDoc, ctx))?.tickets[card.id];
      return t?.status === "ready" && t;
    }, 9000);
    expect(ticket).toMatchObject({ runEpoch: 1, latestReport: { state: "ready", summary: "checked" } });
    expect(feedback).toContain("Missing required: summary");
    expect(feedback).not.toContain("files");
  });

  it("uses only active settings declarations and hides unexpected keys and values", async () => {
    const tool = createGlobalSettingsToolsExtension(() => { throw new Error("must not run"); })
      .tools!.find(t => t.name === "kulo_settings_update")!;
    expect(tool.description).toContain("JSON object string");
    const call: ToolHookCall = { type: "toolCall", id: "test", name: tool.name,
      arguments: { block: "other", changes: { private: true }, title: "opaque" } };
    const error = { isError: true, output: [], diagnostics: [{ severity: "error", code: "invalid_arguments", message: "raw dump" }] } as const;
    const api = (active: boolean) => ({ agent: async () => ({ tools: active ? [tool] : [], deferred: [tool] }) }) as unknown as HookApi;
    const hint = async (active: boolean) => (await correctPiInput(call, { ...error, output: [] }, api(active), ctx)).diagnostics![0]!.message;
    const message = await hint(true);
    expect(message).toContain("changes (type)");
    expect(message).toContain("block (enum)");
    expect(message).toContain('"presentation"');
    expect(message).not.toMatch(/opaque|private|raw dump/);
    expect(await hint(false)).not.toMatch(/changes|presentation|raw dump/);
  });

  it("keeps private connectors out of settings and offers only Lark status", () => {
    const settings = { audience: "settings", settingsModule: "connections" } as ToolSurfaceRuntimeState;
    for (const name of ["kulo_home_assistant", "kulo_spark_mail"]) {
      expect(isToolSurfaceAllowed(name, settings)).toBe(false);
      expect(isToolSurfaceAllowed(name, { ...settings, audience: "chat" })).toBe(true);
    }
    const lark = createAssistantToolsExtension(() => { throw new Error("must not run"); })
      .tools!.find(t => t.name === "kulo_lark_bridge")!;
    const wrapper = createSettingsTierExtension().wraps!.find(w => w.kind === "tool" && w.tool === lark.name)!;
    if (wrapper.kind !== "tool") throw new Error("missing tool wrapper");
    expect(wrapper.wrap(lark).parameters).toMatchObject({ properties: { action: { enum: ["status"] } } });
    expect(JSON.stringify(lark.parameters)).toContain("propose_reply");
  });

  it("shares archive constraints with batch reads and rejects ambiguous IDs before opening an archive", async () => {
    const read = toolOutputReadTool({} as never);
    expect(read.parameters).toBe(localBatchReads.kulo_tool_output_read!.parameters);
    for (const args of [{}, { archive_id: "one", tool_call_id: "two" }, { tool_call_id: "a", start_line: 4, end_line: 2 }]) {
      expect(localBatchReads.kulo_tool_output_read!.valid(args)).toBe(false);
      expect(await read.execute(args, {} as never, ctx)).toMatchObject({ isError: true });
    }
  });

  it("does not invite retries for nested, blocked, interrupted or already executed calls", () => {
    const call = { name: "write" } as ToolHookCall;
    const error = (code: string): ToolExecutionResult => ({
      output: [], isError: true, diagnostics: [{ severity: "error", code, message: "failure" }],
    });
    for (const code of ["blocked", "interrupted", "tool_error", "tool_unavailable"]) {
      expect(isPiInputRejection(call, error(code))).toBe(false);
    }
    const invalid = error("invalid_arguments");
    expect(isPiInputRejection({ ...call, parent: { callId: "p", taskId: 1 } } as ToolHookCall, invalid)).toBe(false);
    expect(isPiInputRejection(call, { ...invalid, details: { done: true } })).toBe(false);
    expect(isPiInputRejection(call, { ...invalid, output: [{ type: "text", text: "sent" }] })).toBe(false);
  });
});
