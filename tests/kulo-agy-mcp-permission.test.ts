import { describe, expect, it } from "vitest";
import {
  decideMainBrainPermission, type MainBrainPermissionRequest,
} from "../packages/env/src/main-brain-permission-policy.js";

const once = { id: "approve", kind: "allow_once", label: "Allow once" };
const reject = { id: "reject", kind: "reject_once", label: "Deny" };
const always = { id: "remember", kind: "allow_always", label: "Always allow" };
const rawInput = {
  ServerName: "kulo-brain", ToolName: "kulo_dispatch",
  Arguments: { goal: "Review the sample", read_only: true, agent: "checker" },
};
const request: MainBrainPermissionRequest = {
  kind: "antigravity", posture: "isolated_brain", cwd: ".", choices: [always, reject, once],
  enabledMcpTools: ["kulo_dispatch"], title: "MCP Tool kulo_dispatch",
  toolKind: "execute", toolName: "call_mcp_tool", rawInput,
};

describe("Antigravity 1.6 structured MCP permission", () => {
  it("selects a one-off grant for a tool advertised by this conversation", () => {
    for (const enabledMcpTools of [request.enabledMcpTools, undefined]) {
      expect(decideMainBrainPermission({ ...request, enabledMcpTools })).toMatchObject({
        allow: true, category: "kulo_tool", choiceId: once.id,
      });
    }
  });

  it("never infers approval from a title, a foreign server, or a wider grant", () => {
    const invalid: Partial<MainBrainPermissionRequest>[] = [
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

  it("keeps native commands and other clients outside the wrapper", () => {
    for (const override of [{ kind: "hermes" as const }, { toolName: "run_command" }, { toolName: undefined }]) {
      expect(decideMainBrainPermission({ ...request, ...override })).toMatchObject({ allow: false, choiceId: reject.id });
    }
  });
});
