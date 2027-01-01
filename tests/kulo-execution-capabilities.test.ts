import type { ToolRegistration } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { describe, expect, it } from "vitest";
import { arbitrateCapabilities } from "../packages/hub/src/capability-arbitrator.js";
import { computerAccess, executionCapabilities, executionToolNames } from "../packages/hub/src/execution-capabilities.js";
import { memberToolNames } from "../packages/hub/src/member-execution-tools.js";
import {
  collectExecutionTools, TOOL_SURFACE_BY_NAME, TOOL_SURFACE_ENTRIES, type ToolSurfaceRuntimeState,
} from "../packages/hub/src/tool-surface.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";

const settings = { browserEnabled: true, desktopEnabled: true };
const device = makeEnvDescriptor({ id: "target", capabilities: ["agent-browser", "agent-desktop"] });
const ticket = {
  executionDomain: "computer", executionVersion: "member-v1", envId: device.id, scratchDir: "/scratch",
  memberExecution: { version: 1, scope: "private", memberId: "analyst", authorId: "analyst", mode: "self", sourceEntryId: 1, grantKey: "test" },
} as P.TicketRecord;
const runtime = (t: Readonly<P.TicketRecord>): ToolSurfaceRuntimeState => {
  const access = computerAccess(device, settings, t);
  return { audience: "computer-worker", webSearchAvailable: true, memoryEnabled: false, sharedMemoryEnabled: false,
    ttsEnabled: false, customizationEnabled: false, deviceInviteAvailable: false, readOnly: t.readOnly,
    executionTrustMode: "sandboxed", computerUseBrowserEnabled: access.browserEnabled, computerUseDesktopEnabled: access.desktopEnabled };
};
const shared = (t: P.TicketRecord, sandboxed = true) =>
  new Set([...memberToolNames(t, sandboxed, runtime)].filter(n => executionToolNames.has(n)));

describe("shared execution capabilities", () => {
  it("requires a sharing decision for each new computer worker tool and common MCP port", () => {
    // Separate grants cover workspace files, reporting, connections and specialist services.
    // Agent management, private data and host privileges are never inherited by default.
    const local = [
      "read", "write", "edit", "bash", "kulo_report", "kulo_tool_output_read", "kulo_publish_asset", "kulo_service", "kulo_artifact",
      "kulo_connections", "kulo_connection_use", "kulo_connection_request", "kulo_host_action", "kulo_subagent",
      "kulo_media_capabilities", "kulo_generate_image", "kulo_media_job", "kulo_synthesize_speech", "kulo_memory_recall", "kulo_memory_retain",
    ];
    const tools = TOOL_SURFACE_ENTRIES.filter(e => e.audiences.includes("computer-worker")).map(e => e.name);
    expect([...executionCapabilities.flatMap(c => c.builtin), ...local, ...P.ANDROID_TOOL_CATALOG.map(a => a.name)].sort()).toEqual(tools.sort());
    const commonPorts = P.EXTERNAL_AGENT_MCP_TOOL_NAMES.filter(name => P.MAIN_BRAIN_MCP_TOOL_NAMES.some(n => n === name));
    const sharedPorts = executionCapabilities.flatMap(c => c.mcp ? [c.mcp] : []);
    expect([...sharedPorts, "kulo_connections", "kulo_service", "kulo_tool_output_read", "kulo_android"].sort()).toEqual(commonPorts.sort());
    for (const scope of ["main", "worker_project", "worker_ephemeral"] as const) {
      const input: P.CapabilityArbitrationInput = { scope, kind: "acp", posture: "isolated_brain",
        host: { ...settings, androidOnline: false, hasSkills: true, hasConnections: false, allowCollab: false, memoryEnabled: false } };
      expect(arbitrateCapabilities(input).enabledMcpTools).toEqual(expect.arrayContaining(sharedPorts));
      expect(arbitrateCapabilities({ ...input, httpMcp: false }).enabledMcpTools).toEqual([]);
    }
  });

  it("rejects missing, duplicated or inconsistently deferred registrations during assembly", () => {
    const tools = [...executionToolNames].map(name =>
      ({ name, deferred: TOOL_SURFACE_BY_NAME.get(name)!.tier === "deferred" }) as ToolRegistration);
    expect(collectExecutionTools([{ tools }])[0]).toBe(tools[0]);
    expect(() => collectExecutionTools([{ tools: tools.slice(1) }])).toThrow(/Missing execution tool/);
    expect(() => collectExecutionTools([{ tools }, { tools }])).toThrow(/Duplicate execution tool/);
    expect(() => collectExecutionTools([{ tools: tools.map(t => ({ ...t, deferred: !t.deferred })) }])).toThrow(/Inconsistent/);
  });

  it("shares the full base set across identities, without requiring a project, specific model or task label", () => {
    const m = ticket.memberExecution!;
    for (const grant of [m, { ...m, memberId: "kulo", authorId: "kulo" }, { ...m, authorId: "kulo", mode: "delegated" as const }]) {
      expect(shared({ ...ticket, memberExecution: grant })).toEqual(executionToolNames);
    }
    expect(shared({ ...ticket, scratchDir: undefined }).has("kulo_skill_materialize")).toBe(false);
    expect(executionToolNames.has("kulo_computer_handoff")).toBe(false);
    expect(shared({ ...ticket, readOnly: true }).has("kulo_browser")).toBe(true);
    expect(shared({ ...ticket, readOnly: true }).has("kulo_desktop")).toBe(true);
  });

  it("fails closed on incomplete, invalid and non-interactive grants even when a device is available", () => {
    const m = ticket.memberExecution!;
    expect(shared(ticket, false).size).toBe(0);
    for (const change of [
      { memberExecution: undefined }, { executionDomain: "android" }, { schedule: {} }, { parentTicketId: "T-0" },
      ...[{ previewOnly: true }, { grantKey: "" }, { sourceEntryId: undefined }, { sourceEntryId: -1 },
        { memberId: "other" }, { authorId: "other", mode: "delegated" }, { authorId: "evolver", memberId: "evolver" },
      ].map(patch => ({ memberExecution: { ...m, ...patch } })),
    ]) {
      const t = { ...ticket, ...change } as P.TicketRecord;
      expect(shared(t).size).toBe(0);
      expect(computerAccess(device, settings, t).capabilities).toEqual([]);
    }
    expect(computerAccess({ ...device, id: "other" }, settings, ticket).capabilities).toEqual([]);
    expect(computerAccess({ ...device, online: false }, settings, ticket).capabilities).toEqual([]);
  });
});
