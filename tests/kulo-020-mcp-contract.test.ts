import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { AssistantEntry, defineEntry, type JsonObject, type ConversationId } from "@earendil-works/pi-durable";
import {
  EnvManager, isValidExternalStreamDelta,
  type ExternalAgentToolHandler, type MainBrainToolHandler,
} from "@kulo/env";
import { arbitrateCapabilities, type KuloHub } from "@kulo/hub";
import {
  CapabilityKernelError, createCapabilityKernel,
} from "../packages/hub/src/capability-kernel.js";
import { ComputerService } from "../packages/hub/src/computer/computer-service.js";
import { ComputerSurfaceRegistry } from "../packages/hub/src/computer/computer-surfaces.js";
import { createComputerUseTools } from "../packages/hub/src/tools-computer-use.js";
import {
  createMainBrainMcpDispatcher, MAIN_BRAIN_MCP_RESULT_MAX_BYTES, MainBrainMcpDispatchError,
} from "../packages/hub/src/main-brain-wiring.js";
import {
  defaultRolePresets, EXTERNAL_AGENT_KINDS, isSupportedExternalAgentKind,
  KULO_BROWSER_ACTIONS, KULO_BROWSER_TOOL_SCHEMA, KULO_DESKTOP_ACTIONS, KULO_DESKTOP_TOOL_SCHEMA,
  MAIN_BRAIN_MCP_TOOL_NAMES,
  mainBrainPostureForKind, parseMainBrainProviderId,
  type CapabilityArbitrationInput, type EnvNodeDescriptor, type ExternalAgentKind,
  type ExternalAgentStreamDelta, type TicketRecord,
} from "@kulo/protocol";
import {
  EXTERNAL_AGENT_MCP_TOOLS, MAIN_BRAIN_MCP_TOOLS, startExternalAgentMcp, startMainBrainMcp,
} from "../packages/env/src/loopback-mcp-server.js";
import {
  dispatchMainBrainCapability, dispatchMainBrainMessages, dispatchMainBrainSchedule,
  type MainBrainToolArgHelpers,
} from "../packages/hub/src/main-brain-tools.js";
import { nativeMemoryScopeInTx } from "../packages/hub/src/native-memory-scope.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { KuloStateDoc, WorkerRelayEntry } from "../packages/hub/src/state.js";
import { KuloUserEntry } from "../packages/hub/src/ui-cards.js";
import { evaluateInScopeWorkerPermission } from "../packages/hub/src/ticket-dispatch.js";
import { ensureExternalPermissionUserFallback } from "../packages/hub/src/core/hub-confirmations.js";
import {
  formatConnectionRequestMessage, formatMediaRelayMessage, formatStagedDiffRelayLines, formatWorkerRelayMessage,
} from "../packages/hub/src/prompts/events-and-jobs.js";
import { buildExternalAgentRunRequest } from "../packages/hub/src/prompts/external-agent.js";
import { callMcpJsonRpc } from "./helpers/acp-harness.js";
import { makeEnvDescriptor, MemoryKeyStore } from "./helpers/domain-fixtures.js";
import { createHubFixture, setExecutionTrustMode, textTurn } from "./helpers/hub-harness.js";
import { registerCleanup, TINY_PNG, useTempDir, waitFor, writeFile } from "./helpers/temp-env.js";

const j = path.join;
const OK_SVG = '<svg viewBox="0 0 240 120"><rect x="10" y="10" width="80" height="40"/><text x="20" y="35">Hub</text><rect x="140" y="10" width="80" height="40"/><text x="150" y="35">MCP</text><line x1="90" y1="30" x2="140" y2="30"/></svg>';
const UI_SPEC = JSON.stringify({
  root: "card",
  elements: {
    card: { type: "Card", props: { title: "Review" }, children: ["note"] },
    note: { type: "TextField", props: { field: "note", label: "Note" } },
  },
});

function mcpClient(url: string, auth: string) {
  let seq = 1;
  const rpc = (method: string, params?: unknown) =>
    callMcpJsonRpc(url, auth, { jsonrpc: "2.0", id: seq++, method, ...(params ? { params } : {}) });
  const call = async (name: string, args: unknown = {}) => {
    const res = await rpc("tools/call", { name, arguments: args });
    const body = res.body as { result?: { isError?: boolean; content?: Array<{ text: string }> }; error?: { code: number; message: string } };
    const text = body.result?.content?.[0]?.text ?? "";
    let json: any;
    try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
    return { status: res.status, body, result: body.result, error: body.error, isError: Boolean(body.result?.isError), text, json };
  };
  return { rpc, call, list: async () => ((await rpc("tools/list")).body.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name) };
}

function captureHandlers() {
  let mb: MainBrainToolHandler | undefined;
  let ext: ExternalAgentToolHandler | undefined;
  const oMb = EnvManager.prototype.setMainBrainToolHandler;
  const oExt = EnvManager.prototype.setExternalAgentToolHandler;
  vi.spyOn(EnvManager.prototype, "setMainBrainToolHandler").mockImplementation(function (this: EnvManager, h) {
    if (h) mb = h;
    oMb.call(this, h);
  });
  vi.spyOn(EnvManager.prototype, "setExternalAgentToolHandler").mockImplementation(function (this: EnvManager, h) {
    if (h) ext = h;
    oExt.call(this, h);
  });
  return { getMb: () => mb!, getExt: () => ext! };
}

function makeFakeDevices(dir: string): EnvNodeDescriptor[] {
  return [
    makeEnvDescriptor({ id: "local", name: "HubMac", platform: "darwin", rootDir: dir, capabilities: ["agent-browser", "agent-desktop", "external-agents"] }),
    makeEnvDescriptor({
      id: "phone-1", name: "Pixel 9", platform: "android", executionKind: "native-device", rootDir: "",
      capabilities: ["android-device"], android: { enabled: true, paused: false, grants: ["tap", "screen"] } as never,
    }),
    makeEnvDescriptor({
      id: "phone-2", name: "Galaxy S25", platform: "android", executionKind: "native-device", rootDir: "",
      capabilities: ["android-device"], android: { enabled: true, paused: false, grants: ["tap", "screen"] } as never,
    }),
  ];
}

async function seedProjectAndTicket(hub: KuloHub, opts: {
  id: string; convId: number; projectId?: string; readOnly?: boolean; envId?: string;
  androidDeviceIds?: string[]; connectionIds?: string[]; allowSubagents?: boolean;
  collabDepth?: number; collabAncestors?: string[]; role?: string; kind?: ExternalAgentKind;
}) {
  const project = opts.projectId ? await hub.projects.get(opts.projectId, BG) : undefined;
  const ws = project?.workspaceDir ?? useTempDir(`kulo-ws-${opts.id}-`);
  const scratch = useTempDir(`kulo-scr-${opts.id}-`);
  const runId = `run-${opts.id}`;
  await hub.harness.commit(async (tx) => {
    const st = await tx.doc(KuloStateDoc);
    st.tickets[opts.id] = JSON.parse(JSON.stringify({
      id: opts.id, commandId: `cmd-${opts.id}`, title: `Ticket ${opts.id}`, goal: "Verify MCP contract",
      scope: ws, role: opts.role ?? (opts.readOnly ? "scout" : "coder"), status: "running",
      envId: opts.envId ?? "local", workspaceDir: ws, scratchDir: scratch, projectId: opts.projectId,
      directoryId: project?.directoryId, grantRevision: project?.grantRevision, projectRevision: project?.revision,
      workerConversationId: opts.convId, originConversationId: 1, originTopicId: "root",
      runEpoch: 1, readOnly: opts.readOnly, createdAt: 1, updatedAt: 1,
      ...(opts.androidDeviceIds ? { androidDeviceIds: opts.androidDeviceIds, executionDomain: "android" as const } : {}),
      ...(opts.connectionIds ? { connectionIds: opts.connectionIds, connectionRevisions: Object.fromEntries(opts.connectionIds.map((c) => [c, 1])) } : {}),
      ...(opts.collabDepth !== undefined ? { collabDepth: opts.collabDepth } : {}),
      ...(opts.collabAncestors ? { collabAncestors: opts.collabAncestors } : {}),
      externalExecution: {
        runId, binding: { kind: opts.kind ?? "acp", envId: opts.envId ?? "local", verifiedAt: 1 },
        allowSubagents: Boolean(opts.allowSubagents), children: {},
      },
    }));
  }, BG);
  return { ws, scratch, runId };
}

afterEach(() => vi.restoreAllMocks());

describe("Kulo 0.2.0 MCP & Capability Contract Suite", () => {
  it("returns non-executing tool errors only for enabled MCP tools and permits corrected calls", async () => {
    const handler = vi.fn(async () => ({ ok: true }));
    const onCorrection = vi.fn();
    const mcp = await startMainBrainMcp({
      runId: "run", taskId: "task", runEpoch: 1, cwd: useTempDir(), conversationId: 1, turnToken: "fixture",
      enabledTools: ["kulo_dispatch", "kulo_memory"], handler, onCorrection,
    });
    registerCleanup(() => mcp.close());
    const { call, rpc } = mcpClient(mcp.server.url, mcp.server.headers[0]!.value);
    const init = (await rpc("initialize")).body.result as { instructions: string };
    expect(init.instructions).not.toMatch(/kulo_tasks|approve_permission|kulo_life|health_status/);
    for (let i = 1; i <= 13; i++) {
      const disabled = await call("kulo_tasks", { action: "stop" });
      expect(disabled.error?.code).toBe(-32602);
      expect(disabled.error).not.toHaveProperty("data");
    }
    for (const [name, args] of [["kulo_dispatch", { goal: "review", execute_at: "", repeat_every_seconds: 0 }],
      ["kulo_memory", { action: "history_search", query: "" }]] as const) {
      for (let i = 1; i <= 12; i++) {
        const bad = await call(name, args);
        const data = { code: "invalid_arguments", tool: name, side_effect: false };
        if (name === "kulo_memory") {
          expect(bad.result).toMatchObject({ isError: true, structuredContent: data });
          expect(bad.text).toContain("No search was run");
        } else {
          expect(bad.result).toMatchObject({ isError: true, structuredContent: data });
          expect(bad.text).toContain("execute_at");
        }
        expect(JSON.stringify(bad.body).includes("[KULO_RUNAWAY]")).toBe(i === 3);
      }
      expect((await call(name, args)).json).toMatchObject({ source: "runaway_guard", code: "runaway_action_blocked" });
    }
    expect(handler).not.toHaveBeenCalled();
    expect((await call("kulo_dispatch", { goal: "review" })).json).toEqual({ ok: true });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(onCorrection.mock.calls).toEqual([
      ...Array(12).fill(["kulo_dispatch", "invalid_input"]), ...Array(12).fill(["kulo_memory", "history_search_missing_query"]),
    ]);
  });

  it("treats only the exact empty history search cursor as a first page and preserves filters", async () => {
    const handler = vi.fn(async ({ args }) => args);
    const mcp = await startMainBrainMcp({
      runId: "run", taskId: "task", runEpoch: 1, cwd: useTempDir(), conversationId: 1, turnToken: "fixture", handler,
    });
    registerCleanup(() => mcp.close());
    const { call } = mcpClient(mcp.server.url, mcp.server.headers[0]!.value);
    const search = { action: "history_search", query: "memo", role: "user", limit: 20 };
    expect((await call("kulo_memory", { ...search, cursor: "", limit: 30 })).json).toEqual(search);
    for (const cursor of [" ", "page-2"]) {
      expect((await call("kulo_memory", { ...search, cursor })).json).toEqual({ ...search, cursor });
    }
    for (const args of [{ ...search, cursor: null }, { ...search, cursor: "", ref: "other" }, { action: "history_recent", cursor: "" }]) {
      expect((await call("kulo_memory", args)).result).toMatchObject({ isError: true, structuredContent: { code: "invalid_arguments", side_effect: false } });
    }
    expect(handler).toHaveBeenCalledTimes(3);
  });

  it("1. Main Brain MCP end-to-end: exercises MAIN_BRAIN_MCP_TOOL_NAMES through HTTP -> MainBrainWiring -> CapabilityKernel -> HubCapabilitiesWiring", async () => {
    const cap = captureHandlers();
    const fix = await createHubFixture({
      prefix: "kulo-mb-contract-", enableLocalEnv: true,
      hubInit: { dataProtection: { keyStore: new MemoryKeyStore() } },
      config: { executionTrustMode: "sandboxed" },
      respond: () => textTurn("ok"),
    });
    const { hub, dir } = fix;
    hub._rt.androidHubId = "hub-contract-1";
    const devs = makeFakeDevices(dir);
    vi.spyOn(hub.envManager, "listEnvs").mockImplementation(() => structuredClone(devs));
    vi.spyOn(hub.envManager, "getEnvDescriptor").mockImplementation((id) => devs.find((d) => d.id === id));
    vi.spyOn(hub.envManager, "pickDefaultWorkerEnvId").mockReturnValue("local");
    vi.spyOn(hub.envManager, "pickDefaultEnvId").mockReturnValue("local");

    await setExecutionTrustMode(hub, "sandboxed");
    await hub.configureComputerUse({
      browserEnabled: true, desktopEnabled: true,
      expectedRevision: (await hub.capabilities.snapshot()).revision, commandId: "cu-1",
    });
    await hub.memoryRuntime.builtinMemory.setEnabled(true, (await hub.memoryRuntime.builtinMemory.getStateView()).revision);
    await hub.harness.commit(async (tx) => {
      const s = await tx.doc(KuloSettingsDoc);
      s.externalClients = {
        "antigravity:local": {
          id: "antigravity:local", kind: "antigravity", envId: "local", executable: process.execPath,
          // Exercise Kulo web through the MCP contract.
          capabilityHints: { nativeWebSearch: false },
          models: [{ id: "gemini-4-neon", name: "Neon", isDefault: true }], verifiedAt: 1, updatedAt: 1,
        },
      };
      s.model.mainBrain = { provider: "acp:antigravity", modelId: "gemini-4-neon", thinkingLevel: "medium" };
    }, BG);
    await hub._applyLiveSettings((await hub.harness.snapshot(KuloSettingsDoc, BG))!, BG);

    const skillSrc = useTempDir("kulo-skill-src-");
    writeFile(j(skillSrc, "SKILL.md"), "---\nname: contract-skill\ndescription: Contract\n---\nBody\n");
    const mbSkills = await hub.skills.manage({ action: "import", source: skillSrc, audiences: ["chat", "worker"], commandId: "imp-1" });
    const mbSkillId = mbSkills.skills.find((s) => s.name === "contract-skill")!.id;

    const proj = await hub.projects.create({ name: "ContractProj", deviceId: "local", workspaceDir: useTempDir("kulo-proj-"), commandId: "proj-c1" }, BG);
    const searchSpy = vi.spyOn(hub.search, "search").mockResolvedValue({ results: [{ title: "Kulo", url: "https://example.com", snippet: "ok" }] } as never);
    const fetchSpy = vi.spyOn(hub.search, "fetch").mockResolvedValue({ url: "https://example.com", status: 200, text: "hello web" } as never);
    const cuSpy = vi.spyOn(hub.envManager, "requestComputerUse").mockResolvedValue({ ok: true, tool: "browser", action: "status", data: { url: "https://example.com" } });
    const andSpy = vi.spyOn(hub.envManager, "requestAndroid").mockImplementation(async (_id, r) => ({
      version: 1, operationId: r.operationId, ticketId: r.ticketId, runEpoch: r.runEpoch, action: r.action, status: "completed", data: { ok: true },
    }));
    const voiceSpy = vi.spyOn(hub.voice, "synthesize").mockResolvedValue({ bytes: Buffer.from("UklGRiQAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQAAAAA=", "base64"), mimeType: "audio/wav" });
    vi.spyOn(hub.voice, "snapshot").mockResolvedValue({ tts: { enabled: true, hasCredential: true } } as never);
    const mediaCreateSpy = vi.spyOn(hub.mediaJobs, "create").mockResolvedValue({ id: "mj-1", kind: "image", status: "queued", source: { conversationId: 1, topicId: "root" } } as never);
    const mediaGetSpy = vi.spyOn(hub.mediaJobs, "get").mockImplementation(async (id) => ({
      id, kind: "image", status: "completed",
      source: { conversationId: id === "mj-other" ? 999 : 1, topicId: "root" },
    } as never));
    vi.spyOn(hub.mediaJobs, "list").mockResolvedValue([{ id: "mj-1", status: "queued", source: { conversationId: 1, topicId: "root" } }] as never);
    vi.spyOn(hub.appleHealth, "isDegraded").mockReturnValue(false);
    vi.spyOn(hub.appleHealth, "getConfig").mockReturnValue({ enabled: true, aiAccessEnabled: true } as never);
    vi.spyOn(hub.appleHealth, "getStatus").mockReturnValue({ enabled: true, metrics: 3 } as never);
    vi.spyOn(hub.appleHealth, "getDigest").mockReturnValue({ date: "2026-12-09", steps: 8200 } as never);
    vi.spyOn(hub.appleHealth, "query").mockReturnValue({ ok: true, items: [] } as never);
    vi.spyOn(hub.larkConnector, "status").mockResolvedValue({ enabled: true, profiles: [] } as never);
    vi.spyOn(hub.larkConnector, "listChats").mockResolvedValue({ chats: [{ chatId: "oc_1", name: "Core" }] } as never);
    vi.spyOn(hub.sparkMail, "status").mockResolvedValue({ enabled: true, envId: "local", envName: "HubMac" } as never);
    vi.spyOn(hub.sparkMail, "invokeRead").mockResolvedValue({ ok: true, emails: [{ id: "m-1", subject: "Hi" }] } as never);

    const bridge = hub._rt.connectionsBridge;
    const connListSpy = vi.spyOn(bridge, "list").mockResolvedValue({ connections: [], grantedConnectionIds: [], requests: [] } as never);
    const connDescSpy = vi.spyOn(bridge, "describe").mockResolvedValue({ id: "conn-1", revision: 2, name: "Prod" } as never);
    const connDecideSpy = vi.spyOn(bridge, "decide").mockResolvedValue({ id: "req-1", status: "approved" } as never);
    const connGrantSpy = vi.spyOn(bridge, "grant").mockResolvedValue({ ticketId: "T-CONN", connectionIds: ["conn-1"] } as never);
    const connUseSpy = vi.spyOn(bridge, "use").mockResolvedValue({ kind: "mcp", output: "ok" } as never);

    let turnToken = "", runId = "", taskId = "", runEpoch = 0;
    let permTaskId = "";
    let permKind: ExternalAgentKind = "codex";
    const respondReqs: unknown[] = [];
    let releaseRun!: () => void;
    const runHold = new Promise<void>((r) => void (releaseRun = r));
    registerCleanup(() => releaseRun());
    vi.spyOn(hub.envManager, "requestExternalAgent").mockImplementation(async (_envId, req) => {
      if (req.operation === "run" && req.mainBrain) {
        turnToken = req.mainBrain.turnToken;
        ({ requestId: runId, taskId, runEpoch } = req);
        return {
          type: "run",
          run: { id: req.requestId, taskId: req.taskId, runEpoch: req.runEpoch, kind: "antigravity", state: "running", text: "", events: [], permissions: [], nextSequence: 1, quiescent: false },
        };
      }
      if (req.operation === "respond") {
        respondReqs.push(req);
        return {
          type: "run",
          run: { id: req.runId, taskId: permTaskId, runEpoch: 1, kind: permKind, state: "running", text: "", events: [], permissions: [], nextSequence: 2, quiescent: false },
        };
      }
      if (req.operation === "inspect" && req.runId.startsWith("mb-")) await runHold;
      const st = req.operation === "cancel" || req.operation === "close" ? "cancelled" : req.operation === "run" ? "running" : "completed";
      return {
        type: "run",
        run: {
          id: req.operation === "run" ? req.requestId : req.runId,
          taskId: req.operation === "run" ? req.taskId : "main-brain-conv-1",
          runEpoch: 1, kind: "antigravity", state: st, text: st === "completed" ? "Done" : "",
          events: [], permissions: [], nextSequence: 2, quiescent: req.operation !== "run",
        },
      };
    });

    const other = await hub.createTopic("Earlier discussion");
    await hub.harness.commit(async tx => {
      const cid = other.conversationId as ConversationId, text = "核对原话，周会时间改为九点半";
      await tx.appendEntry(KuloUserEntry, cid, {
        data: { kuloContentVersion: 1, text, attachments: [], projectScope: null, createdAt: 1 },
        model: [{ role: "user", content: text, timestamp: 1 }],
      });
      await tx.appendEntry(defineEntry<JsonObject>(AssistantEntry.kind), cid, { data: {}, model: [textTurn("收到")] });
    }, BG);
    await hub.memoryRuntime.builtinMemory.history.drain();
    const msgPromise = hub.sendUserMessage("Run full capability audit. Set quiet hours to strict, 23:00 to 07:00 UTC.", {}, BG);
    await waitFor(() => turnToken.length > 0);
    const mbMcp = await startMainBrainMcp({
      runId, taskId, runEpoch, cwd: dir, conversationId: 1, turnToken,
      handler: (inv) => cap.getMb()({ ...inv, envId: "local" }),
    });
    registerCleanup(() => mbMcp.close());
    const cli = mcpClient(mbMcp.server.url, mbMcp.server.headers[0]!.value);
    const init = (await cli.rpc("initialize")).body.result as { instructions: string };
    expect(init.instructions).toContain("transfer(task_id,mode=supervisor|owner,member_id?)");
    expect(init.instructions).toMatch(/\[KULO_EXTERNAL_PERMISSION\].*approve_permission/);
    expect(init.instructions).toMatch(/\[KULO_HOST_ACTION_REQUEST\].*decide_host_action/);
    expect(init.instructions).toContain("health_status for Apple Health");
    expect(init.instructions).not.toContain("ha_status");
    expect(await cli.list()).toEqual([...MAIN_BRAIN_MCP_TOOL_NAMES]);

    fetchSpy.mockResolvedValueOnce({ status: 200, text: "x".repeat(48000) + "END" } as never);
    const large = await cli.call("kulo_web", { action: "fetch", url: "https://example.com" });
    expect(large.json).toMatchObject({ truncated: true, read_with: "kulo_tool_output_read" });
    expect(large.text.length).toBeLessThan(8000);
    const read = "kulo_tool_output_read", reference = { archive_id: large.json.archive_id };
    expect((await cli.call(read, { ...reference, start_line: 201 })).json).toMatchObject({ status: "ok", text: expect.stringContaining("END") });
    expect((await cli.call(read, { tool_call_id: large.json.tool_call_id, start_line: 2, end_line: 2 })).json.text).toBe("x".repeat(240));
    for (const [args, correction] of [
      [{}, "missing_output_id"],
      [{ ...reference, tool_call_id: large.json.tool_call_id }, "multiple_output_ids"],
    ] as const) {
      expect((await cli.call(read, args)).result).toMatchObject({
        isError: true, structuredContent: { code: "invalid_arguments", side_effect: false, correction },
      });
    }
    for (const args of [{ ...reference, max_bytes: 131073 }, { ...reference, conversation_id: 2 }, { ...reference, file_path: "other" }]) {
      expect((await cli.call(read, args)).result).toMatchObject({ isError: true, structuredContent: { code: "invalid_arguments", side_effect: false } });
    }

    // Unknown aliases (kulo_history / kulo_task) must not exist
    expect((await cli.call("kulo_history", { query: "x" })).error?.code).toBe(-32602);
    expect((await cli.call("kulo_task", { action: "status" })).error?.code).toBe(-32602);

    // 1. kulo_memory (retain, recall, history_search, secret block)
    const retained = await cli.call("kulo_memory", { action: "retain", content: "User prefers dark mode" });
    expect(retained.isError).toBe(false);
    expect((await cli.call(read, reference)).json).toEqual({ status: "revoked" });
    expect(retained.json).toMatchObject({ engine: "builtin", bank: "private", inserted: true });
    expect((await cli.call("kulo_memory", { action: "retain", content: "Bearer sk-ant-api03-1234567890abcdef1234567890" })).isError).toBe(true);
    const recalled = await cli.call("kulo_memory", { action: "recall", query: "dark mode", budget: "low" });
    expect(recalled.json.engine).toBe("builtin");
    expect(recalled.json.results).toMatchObject([{ text: "User prefers dark mode" }]);
    expect((await cli.call("kulo_memory", { action: "history_search", query: "capability" })).isError).toBe(false);
    const quotes = await cli.call("kulo_memory", { action: "history_search", query: "核对原话 周会", mode: "keywords", scope: "personal" });
    expect(quotes.json?.matches).toHaveLength(1);
    const ref = quotes.json.matches[0].ref;
    const original = await cli.call("kulo_memory", { action: "history_read", ref, offset: 0, max_chars: 100 });
    expect(original.json?.text).toContain("周会时间改为九点半");
    expect(original.json).not.toHaveProperty("messageId");

    // 2. kulo_dispatch + 3. kulo_tasks
    const disp = await cli.call("kulo_dispatch", {
      project_id: proj.id, read_only: true, target_scope: "hub_local",
      scope: "packages/hub", context_summary: "The team uses a short report.",
    });
    expect(disp.isError).toBe(false);
    const tid = disp.json.ticket.id as string;
    expect((await cli.call("kulo_tasks", { action: "status", task_id: tid })).json.tickets).toHaveLength(1);
    expect((await cli.call("kulo_tasks", { action: "inspect", task_id: tid })).isError).toBe(false);
    const steerSpy = vi.spyOn(hub._rt.ticketControl, "steerTicket").mockResolvedValue(disp.json.ticket);
    expect((await cli.call("kulo_tasks", { action: "steer", task_id: tid, text: "Check tests" })).isError).toBe(false);
    expect(steerSpy).toHaveBeenCalled();
    const stopSpy = vi.spyOn(hub._rt.ticketControl, "stopTicket").mockResolvedValue(disp.json.ticket);
    expect((await cli.call("kulo_tasks", { action: "stop", task_id: tid, reason: "done" })).isError).toBe(false);
    expect(stopSpy).toHaveBeenCalled();
    permTaskId = tid;
    await hub.harness.commit(async (tx) => {
      const tk = (await tx.doc(KuloStateDoc)).tickets[tid];
      if (!tk) throw new Error(`missing ticket ${tid}`);
      tk.status = "running";
      delete tk.waiting;
      tk.runEpoch = 1;
      delete tk.finalRelay;
      delete tk.finalRelayPending;
      delete tk.deliveryClaim;
      permKind = tk.externalExecution!.binding.kind;
      tk.externalExecution = {
        ...tk.externalExecution!,
        runId: "r-perm",
        pendingPermissions: [{ id: "p-1", title: "Allow?", choices: [{ id: "c-1", label: "Yes" }] }],
      };
    }, BG);
    const permission = await cli.call("kulo_tasks", { action: "approve_permission", task_id: tid, permission_id: "p-1", run_epoch: 1, mode: "decide", choice_id: "c-1" });
    expect(permission.isError, permission.text).toBe(false);
    expect(respondReqs.length).toBeGreaterThan(0);
    const hostDecideSpy = vi.spyOn(hub._rt.hostActions, "decide").mockResolvedValue({ ok: true } as never);
    expect((await cli.call("kulo_tasks", { action: "decide_host_action", request_id: "h-1", decision: "approve" })).isError).toBe(false);
    expect(hostDecideSpy).toHaveBeenCalled();

    // 4. kulo_messages
    expect((await cli.call("kulo_messages", { action: "digests", hours: 24, limit: 5 })).json.untrustedData).toBe(true);
    expect((await cli.call("kulo_messages", { action: "lark_chats" })).json.untrustedData).toBe(true);
    expect((await cli.call("kulo_messages", { action: "lark_propose_reply", chat_id: "oc_1", text: "Roger" })).json.proposed).toBe(true);
    expect((await cli.call("kulo_messages", { action: "spark_emails" })).json.untrustedData).toBe(true);
    expect((await cli.call("kulo_messages", { action: "spark_propose_draft", to: "a@b.c", subject: "Re", body: "Draft" })).json.proposed).toBe(true);

    // 5. kulo_schedule (checkins + quiet_hours + watch + bad schedule_kind)
    const chk = await cli.call("kulo_schedule", {
      action: "checkin_create", title: "Standup", instruction: "Summarize", schedule_kind: "daily", hour: 9, minute: 30,
    });
    expect(chk.isError).toBe(false);
    const chkId = chk.json.checkin.id as string;
    const skip = { action: "checkin_skip", checkin_id: chkId, plan_version: chk.json.checkin.version, expected_at: chk.json.checkin.nextRunAt };
    const next = await cli.call("kulo_schedule", skip);
    expect(next.isError).toBe(false);
    expect(next.json.checkin.nextRunAt).toBeGreaterThan(skip.expected_at);
    expect((await cli.call("kulo_schedule", skip)).isError).toBe(true);
    const move = { action: "checkin_move", checkin_id: chkId, plan_version: next.json.checkin.version, expected_at: next.json.checkin.nextRunAt };
    const nextAt = move.expected_at + 1800000;
    expect((await cli.call("kulo_schedule", move)).text).toContain("next_at");
    expect((await cli.call("kulo_schedule", { ...move, next_at: nextAt })).json.checkin).toMatchObject({ id: chkId, nextRunAt: nextAt });
    expect((await cli.call("kulo_schedule", { action: "checkin_pause", checkin_id: chkId })).isError).toBe(false);
    expect((await cli.call("kulo_schedule", { action: "checkin_resume", checkin_id: chkId })).isError).toBe(false);
    expect((await cli.call("kulo_schedule", { action: "checkin_delete", checkin_id: chkId })).json.deleted).toBe(true);
    const quietWrite = await cli.call("kulo_schedule", { action: "set_quiet_hours", quiet_enabled: true, quiet_start: "23:00", quiet_end: "07:00", quiet_timezone: "UTC", quiet_mode: "strict", expected_revision: 0 });
    expect(quietWrite.isError, quietWrite.text).toBe(false);
    const wr = await cli.call("kulo_schedule", { action: "watch_create", label: "VIP", mode: "continuous", keywords: ["urgent"] });
    expect(wr.isError).toBe(false);
    expect((await cli.call("kulo_schedule", { action: "watch_delete", rule_id: wr.json.rule.id })).json.deleted).toBe(true);
    expect((await cli.call("kulo_schedule", { action: "checkin_create", title: "Bad", instruction: "x", schedule_kind: "cron" })).isError).toBe(true);

    // 6. kulo_life exposes only supported Apple Health reads, never a simulated success.
    expect((await cli.call("kulo_life", { action: "health_status" })).json.enabled).toBe(true);
    expect((await cli.call("kulo_life", { action: "health_digest", date: "2026-12-09" })).json.steps).toBe(8200);
    expect((await cli.call("kulo_life", { action: "health_summary", days: 7 })).json.ok).toBe(true);
    expect((await cli.call("kulo_life", { action: "ha_status" })).isError).toBe(true);
    expect((await cli.call("kulo_life", { action: "expression_set", face: "happy" })).isError).toBe(true);
    expect((await cli.call("kulo_life", { action: "bogus_life_action" })).result).toMatchObject({ isError: true, structuredContent: { code: "invalid_arguments", side_effect: false } });

    // 7. kulo_browser, kulo_desktop, kulo_android, kulo_skill, kulo_web
    expect((await cli.call("kulo_browser", { action: "open", url: "https://example.com" })).json.ok).toBe(true);
    expect((await cli.call("kulo_browser", { action: "request_user", reason: "2FA login" })).json).toMatchObject({ ok: true, action: "request_user", reason: "2FA login" });
    expect((await cli.call("kulo_browser", { action: "devices" })).json).toMatchObject({ ok: true, action: "devices" });
    expect((await cli.call("kulo_desktop", { action: "snapshot", app: "Finder" })).json.ok).toBe(true);
    expect((await cli.call("kulo_android", { action: "list_devices" })).json).toHaveLength(2);
    expect((await cli.call("kulo_android", { action: "tap", device_id: "phone-1", ref: "btn:1" })).json.status).toBe("completed");
    expect(andSpy).toHaveBeenCalled();
    expect((await cli.call("kulo_skill", { action: "read", id: mbSkillId })).json.content).toContain("Body");
    expect((await cli.call("kulo_web", { action: "search", query: "kulo" })).json.results).toHaveLength(1);
    expect(searchSpy).toHaveBeenCalled();
    expect((await cli.call("kulo_web", { action: "fetch", url: "http://127.0.0.1:8080/secret" })).isError).toBe(true);
    expect((await cli.call("kulo_web", { action: "fetch", url: "https://example.com" })).json.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalled();

    // 8. kulo_connections (list, describe, grant, decide, use across all 5 operation kinds)
    expect((await cli.call("kulo_connections", { action: "list" })).isError).toBe(false);
    expect(connListSpy).toHaveBeenCalled();
    await cli.call("kulo_connections", {
      action: "describe", connection_id: "conn-1", expected_revision: 1,
      category: "credential", name: "Prod", type_label: "API", instructions: "Use wisely",
    });
    expect(connDescSpy).toHaveBeenCalledWith(expect.any(Object), {
      id: "conn-1", expectedRevision: 1, category: "credential", name: "Prod", typeLabel: "API", instructions: "Use wisely",
    }, BG);
    await cli.call("kulo_connections", { action: "grant", ticket_id: "T-CONN", connection_ids: ["conn-1", "conn-1"] });
    expect(connGrantSpy).toHaveBeenCalledWith(expect.any(Object), { ticketId: "T-CONN", connectionIds: ["conn-1"] }, BG);
    await cli.call("kulo_connections", { action: "decide", request_id: "req-1", decision: "approve" });
    expect(connDecideSpy).toHaveBeenCalledWith(expect.any(Object), { requestId: "req-1", decision: "approve" }, BG);
    await cli.call("kulo_connections", { action: "use", connection_id: "conn-1", operation: "ssh", command: "uptime", timeout_ms: 5000 });
    await cli.call("kulo_connections", { action: "use", connection_id: "conn-1", operation: "http", path: "/v1/ping", method: "POST", body: "{}", content_type: "application/json" });
    await cli.call("kulo_connections", { action: "use", connection_id: "conn-1", operation: "app", sub_action: "notes.list", params_json: '{"folder":"work"}' });
    await cli.call("kulo_connections", { action: "use", connection_id: "conn-1", operation: "mcp", sub_action: "list_tools", params_json: '{"query":"ping","limit":5}' });
    await cli.call("kulo_connections", { action: "use", connection_id: "conn-1", operation: "mcp", sub_action: "call_tool", params_json: '{"tool":"ping","arguments":{"v":1}}' });
    expect((await cli.call("kulo_connections", { action: "use", connection_id: "conn-1", operation: "information" })).result).toMatchObject({ isError: true, structuredContent: { code: "invalid_arguments", side_effect: false } });
    expect(connUseSpy.mock.calls.map((c) => c[1])).toEqual([
      { connectionId: "conn-1", operation: { kind: "ssh", command: "uptime", timeoutMs: 5000 } },
      { connectionId: "conn-1", operation: { kind: "http", path: "/v1/ping", method: "POST", body: "{}", headers: { "Content-Type": "application/json" } } },
      { connectionId: "conn-1", operation: { kind: "app", action: "notes.list", params: { folder: "work" } } },
      { connectionId: "conn-1", operation: { kind: "mcp", action: "list_tools", query: "ping", limit: 5 } },
      { connectionId: "conn-1", operation: { kind: "mcp", action: "call_tool", tool: "ping", arguments: { v: 1 } } },
    ]);
    expect(cuSpy).toHaveBeenCalled();

    // 9. kulo_present (ui_show/update with actions, spec_json safety, diagram, publish_asset, inspect_asset scope/internalOnly, speech, media)
    const shown = await cli.call("kulo_present", {
      action: "ui_show", title: "Card A", spec_json: UI_SPEC,
      actions: [{ id: "ok", label: "Save", kind: "submit", fields_json: JSON.stringify([{ name: "note", type: "string", required: true }]) }],
    });
    expect(shown.json.actions).toHaveLength(1);
    const updated = await cli.call("kulo_present", {
      action: "ui_update", card_id: shown.json.cardId, revision: 1, title: "Card B", spec_json: UI_SPEC,
      actions: [{ id: "cancel", label: "Cancel", kind: "cancel" }],
    });
    expect(updated.json.revision).toBe(2);
    expect(updated.json.actions[0].kind).toBe("cancel");
    expect((await cli.call("kulo_present", { action: "ui_show", title: "Bad", spec_json: "{bad json" })).result).toMatchObject({ isError: true, structuredContent: { code: "invalid_arguments", side_effect: false } });
    expect((await cli.call("kulo_present", { action: "ui_show", title: "Proto", spec_json: '{"__proto__":{"polluted":1}}' })).result).toMatchObject({ isError: true, structuredContent: { code: "invalid_arguments", side_effect: false } });
    await expect(hub._rt.capAssembly!.capabilityKernel.present({ scope: "main", conversationId: 1 }, { action: "ui_show", title: "Bad", spec_json: "{bad json" })).rejects.toMatchObject({ name: "CapabilityKernelError", code: "invalid_arguments" });
    await expect(hub._rt.capAssembly!.capabilityKernel.present({ scope: "main", conversationId: 1 }, { action: "ui_show", title: "Proto", spec_json: '{"__proto__":{"polluted":1}}' })).rejects.toMatchObject({ name: "CapabilityKernelError", code: "invalid_arguments" });
    expect((await cli.call("kulo_present", { action: "diagram", title: "Arch", svg: OK_SVG, fallback_text: "Hub -> MCP" })).json.status).toBe("published");

    const ownUp = hub.uploads.saveUpload({ name: "notes.txt", mimeType: "text/plain", bytes: Buffer.from("secret-free notes"), ownerId: "agent:1" });
    const otherUp = hub.uploads.saveUpload({ name: "other.txt", mimeType: "text/plain", bytes: Buffer.from("other conv"), ownerId: "agent:99" });
    hub.uploads.bindAttachments([otherUp], "conversation:99", "agent:99");
    const internalUp = hub.uploads.saveUpload({ name: "ov.txt", mimeType: "text/plain", bytes: Buffer.from("internal overflow"), ownerId: "agent:1", internalOnly: true, internalKind: "tool-overflow" });

    expect((await cli.call("kulo_present", { action: "inspect_asset", asset_id: ownUp.id })).json.text).toBe("secret-free notes");
    expect((await cli.call("kulo_present", { action: "inspect_asset", asset_id: otherUp.id })).isError).toBe(true);
    expect((await cli.call("kulo_present", { action: "inspect_asset", asset_id: internalUp.id })).isError).toBe(true);
    expect((await cli.call("kulo_present", { action: "publish_asset", asset_id: ownUp.id })).json.status).toBe("published");
    expect((await cli.call("kulo_present", { action: "publish_asset", asset_id: internalUp.id })).isError).toBe(true);
    expect((await cli.call("kulo_present", { action: "publish_asset", path: "/etc/passwd" })).isError).toBe(true);

    const tts = await cli.call("kulo_present", { action: "synthesize_speech", text: "Hello Kulo" });
    expect(tts.json).toMatchObject({ status: "published", mimeType: "audio/wav" });
    expect(voiceSpy).toHaveBeenCalled();
    expect((await cli.call("kulo_present", { action: "generate_image", operation_id: "op-img-1", prompt: "A cat" })).json.id).toBe("mj-1");
    expect((await cli.call("kulo_present", { action: "generate_video", operation_id: "op-vid-1", prompt: "Ocean" })).json.id).toBe("mj-1");
    expect(mediaCreateSpy).toHaveBeenCalledTimes(2);
    expect((await cli.call("kulo_present", { action: "media_status", job_id: "mj-1" })).json.id).toBe("mj-1");
    expect((await cli.call("kulo_present", { action: "media_status", job_id: "mj-other" })).isError).toBe(true);
    expect(mediaGetSpy).toHaveBeenCalledTimes(2);

    releaseRun();
    await msgPromise;
    // Because kulo_life(health_status) marked privateHealth=true, livingSummary must NOT record this turn
    expect(await hub._rt.capAssembly!.livingSummary.readGlobal()).toBe("");
  }, 30_000);

  it("2. Worker MCP end-to-end: exercises kulo_browser, kulo_desktop, kulo_android, kulo_skill, kulo_web, kulo_living_summary, kulo_collab_call, kulo_task_report", async () => {
    const cap = captureHandlers();
    const { hub, dir } = await createHubFixture({
      prefix: "kulo-wk-contract-", enableLocalEnv: true, respond: () => textTurn("ok"),
      hubInit: { dataProtection: { keyStore: new MemoryKeyStore() } },
    });
    hub._rt.androidHubId = "hub-wk-1";
    const devs = makeFakeDevices(dir);
    vi.spyOn(hub.envManager, "listEnvs").mockImplementation(() => structuredClone(devs));
    vi.spyOn(hub.envManager, "getEnvDescriptor").mockImplementation((id) => devs.find((d) => d.id === id));
    vi.spyOn(hub.envManager, "pickDefaultWorkerEnvId").mockReturnValue("local");
    vi.spyOn(hub.envManager, "pickDefaultEnvId").mockReturnValue("local");
    await setExecutionTrustMode(hub, "sandboxed");
    await hub.configureComputerUse({ browserEnabled: true, desktopEnabled: true, expectedRevision: (await hub.capabilities.snapshot()).revision, commandId: "cu-w" });
    await hub.memoryRuntime.builtinMemory.setEnabled(true, (await hub.memoryRuntime.builtinMemory.getStateView()).revision);
    await hub.harness.commit(async (tx) => {
      const s = await tx.doc(KuloSettingsDoc);
      s.roles = {
        ...s.roles,
        coder: { ...defaultRolePresets().coder!, allowSubagents: true, readOnly: false },
        scout: { ...defaultRolePresets().scout!, allowSubagents: true, readOnly: true },
        checker: { ...defaultRolePresets().checker!, enabled: true, readOnly: true },
      };
    }, BG);
    await hub._applyLiveSettings((await hub.harness.snapshot(KuloSettingsDoc, BG))!, BG);

    const skillSrc = useTempDir("kulo-wskill-");
    writeFile(j(skillSrc, "SKILL.md"), "---\nname: wk-skill\ndescription: W\n---\nWorker guide\n");
    const wkSkills = await hub.skills.manage({ action: "import", source: skillSrc, audiences: ["chat", "worker"], commandId: "imp-w" });
    const wkSkillId = wkSkills.skills.find((s) => s.name === "wk-skill")!.id;
    vi.spyOn(hub.envManager, "requestComputerUse").mockImplementation(async (_e, req) => ({ ok: true, tool: req.tool, action: req.action, data: {} }));
    vi.spyOn(hub.envManager, "requestAndroid").mockImplementation(async (_id, r) => ({
      version: 1, operationId: r.operationId, ticketId: r.ticketId, runEpoch: r.runEpoch, action: r.action, status: "completed", data: { screen: "home" },
    }));
    vi.spyOn(hub.search, "search").mockResolvedValue({ results: [{ title: "Docs", url: "https://docs.example", snippet: "ok" }] } as never);
    vi.spyOn(hub.search, "fetch").mockResolvedValue({ url: "https://docs.example", status: 200, text: "docs" } as never);

    const projA = await hub.projects.create({ name: "ProjA", deviceId: "local", workspaceDir: useTempDir("kulo-pa-"), commandId: "pa-1" }, BG);
    const projB = await hub.projects.create({ name: "ProjB", deviceId: "local", workspaceDir: useTempDir("kulo-pb-"), commandId: "pb-1" }, BG);

    // Exercise the actual reset before seeding synthetic worker conversations.
    const memory = hub.memoryRuntime.builtinMemory;
    const capAssembly = hub._rt.capAssembly!;
    await capAssembly.livingSummary.updateFromTurn({ userText: "Old preference", assistantText: "Noted" });
    await capAssembly.livingSummary.updateFromTurn({ projectId: projA.id, userText: "Old project milestone", assistantText: "Noted" });
    expect(await capAssembly.livingSummary.readGlobal()).toContain("Old preference");
    expect(await capAssembly.livingSummary.readProject(projA.id)).toContain("Old project milestone");
    await memory.clearAll({ confirm: true, expectedEpoch: memory.getCurrentEpochs().clearTargetEpoch, operationId: "reset-summaries" });
    expect(await capAssembly.livingSummary.readGlobal()).toBe("");
    expect(await capAssembly.livingSummary.readProject(projA.id)).toBe("");

    const wProj = await seedProjectAndTicket(hub, { id: "T-PROJ", convId: 2, projectId: projA.id, readOnly: false, allowSubagents: true });
    const wRo = await seedProjectAndTicket(hub, { id: "T-RO", convId: 3, projectId: projA.id, readOnly: true, allowSubagents: true });
    const wAndRo = await seedProjectAndTicket(hub, { id: "T-ANDRO", convId: 8, readOnly: true, androidDeviceIds: ["phone-1"] });
    const wEph = await seedProjectAndTicket(hub, { id: "T-EPH", convId: 4, readOnly: false, allowSubagents: false, kind: "codex" });
    const wOtherProj = await seedProjectAndTicket(hub, { id: "T-PROJB", convId: 5, projectId: projB.id, readOnly: false });
    const wDepth = await seedProjectAndTicket(hub, { id: "T-DEP2", convId: 6, projectId: projA.id, readOnly: false, allowSubagents: true, collabDepth: 2, collabAncestors: ["coder"] });
    const wCycle = await seedProjectAndTicket(hub, { id: "T-CYC", convId: 7, projectId: projA.id, readOnly: false, allowSubagents: true, collabDepth: 1, collabAncestors: ["checker"] });

    const startWorkerMcp = async (taskId: string, runId: string, cwd: string, allowSubagents = true, androidAvailable = false) => {
      const srv = await startExternalAgentMcp({
        runId, taskId, runEpoch: 1, cwd, allowSubagents, memoryEnabled: true, memoryMode: "builtin",
        browserPoolEnabled: true, desktopEnabled: true, androidAvailable,
        enabledTools: ["kulo_task_context", "kulo_task_report", "kulo_tool_output_read", "kulo_agents", "kulo_request_collaboration", "kulo_collab_call", "kulo_memory_ingest", "kulo_browser", "kulo_desktop", "kulo_android", "kulo_skill", "kulo_web", "kulo_living_summary"],
        handler: (inv) => cap.getExt()({ ...inv, envId: "local" }),
      });
      registerCleanup(() => srv.close());
      return mcpClient(srv.server.url, srv.server.headers[0]!.value);
    };

    const mcProj = await startWorkerMcp("T-PROJ", wProj.runId, wProj.ws, true, true);
    const mcRo = await startWorkerMcp("T-RO", wRo.runId, wRo.ws, true, false);
    const mcAndRo = await startWorkerMcp("T-ANDRO", wAndRo.runId, wAndRo.ws, false, true);
    const mcEph = await startWorkerMcp("T-EPH", wEph.runId, wEph.ws, false, false);
    const mcProjB = await startWorkerMcp("T-PROJB", wOtherProj.runId, wOtherProj.ws, false, false);

    // A ticket RPC obtains all identity fields from the current run on the Hub.
    const currentTicket = (taskId: string) => hub.harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc), t = st.tickets[taskId]!;
      t.externalExecution!.memoryScope = await nativeMemoryScopeInTx(tx);
      return JSON.parse(JSON.stringify(t)) as TicketRecord;
    }, BG);
    const ticket = await currentTicket("T-PROJ"), other = await currentTicket("T-PROJB");
    const runtime = hub._rt.externalRuntime;
    await runtime.outputBoundary(ticket, "begin");
    await runtime.outputBoundary(other, "begin");
    vi.mocked(hub.search.fetch).mockResolvedValueOnce({ status: 200, text: "p".repeat(40000) } as never);
    const page = await mcProj.call("kulo_web", { action: "fetch", url: "https://docs.example" });
    expect(page.json).toMatchObject({ read_with: "kulo_tool_output_read", truncated: true });
    const id = { archive_id: page.json.archive_id, start_line: 2, end_line: 2 };
    expect((await mcProj.call("kulo_tool_output_read", id)).json.text).toBe("p".repeat(240));
    expect((await mcProjB.call("kulo_tool_output_read", id)).json.status).toBe("revoked");
    expect((await mcProjB.call("kulo_tool_output_read", { ...id, task_id: "T-PROJ" })).result).toMatchObject({ isError: true, structuredContent: { code: "invalid_arguments", side_effect: false } });
    await runtime.outputBoundary(ticket, "complete");
    expect((await mcProj.call("kulo_tool_output_read", id)).json).toEqual({ status: "unavailable" });
    await runtime.outputBoundary(ticket, "begin");
    expect((await mcProj.call("kulo_tool_output_read", id)).json.text).toBe("p".repeat(240));
    expect((await mcProjB.call("kulo_tool_output_read", id)).json.status).toBe("revoked");
    await runtime.outputBoundary(ticket, "discard");
    await runtime.outputBoundary(other, "discard");

    // Browser & Desktop: RO allows snapshot/RO-batch/tabs(list), blocks click/request_user/mutating-batch/permissions; RW allows click
    expect((await mcRo.call("kulo_browser", { action: "snapshot" })).isError).toBe(false);
    expect((await mcRo.call("kulo_browser", { action: "tabs", tab_op: "list" })).isError).toBe(false);
    expect((await mcRo.call("kulo_browser", { action: "batch", steps: [{ action: "snapshot" }, { action: "get-url" }] })).isError).toBe(false);
    expect((await mcRo.call("kulo_browser", { action: "click", ref: "e1" })).text).toContain("只读");
    expect((await mcRo.call("kulo_browser", { action: "batch", steps: [{ action: "click", ref: "e1" }] })).isError).toBe(true);
    expect((await mcRo.call("kulo_browser", { action: "request_user", reason: "2FA" })).isError).toBe(false);
    expect((await mcRo.call("kulo_browser", { action: "close" })).isError).toBe(false);
    expect((await mcProj.call("kulo_browser", { action: "click", ref: "e1" })).isError).toBe(false);
    expect((await mcRo.call("kulo_desktop", { action: "snapshot", app: "Finder" })).isError).toBe(false);
    expect((await mcRo.call("kulo_desktop", { action: "click", app: "Finder", ref: "@s1:e1" })).isError).toBe(true);
    expect((await mcProj.call("kulo_desktop", { action: "click", app: "Finder", ref: "@s1:e1" })).isError).toBe(false);

    // Android: RO ticket sees ONLY granted phone-1, allows screen, blocks mutating tap, ungranted phone-2, and computer browser
    expect((await mcAndRo.call("kulo_android", { action: "list_devices" })).json.map((d: any) => d.id)).toEqual(["phone-1"]);
    expect((await mcAndRo.call("kulo_android", { action: "screen", device_id: "phone-1" })).isError).toBe(false);
    expect((await mcAndRo.call("kulo_android", { action: "tap", device_id: "phone-1", ref: "btn:1" })).isError).toBe(true);
    expect((await mcAndRo.call("kulo_android", { action: "screen", device_id: "phone-2" })).isError).toBe(true);
    expect((await mcAndRo.call("kulo_browser", { action: "snapshot" })).isError).toBe(true);

    // Skill & Web
    expect((await mcProj.call("kulo_skill", { action: "materialize", id: wkSkillId })).json.content).toContain("Worker guide");
    expect((await mcProj.call("kulo_skill", { action: "import", source: skillSrc })).result).toMatchObject({ isError: true, structuredContent: { code: "unavailable_action", side_effect: false } });
    expect((await mcProj.call("kulo_web", { action: "search", query: "kulo" })).isError).toBe(false);
    expect((await mcProj.call("kulo_web", { action: "fetch", url: "http://169.254.169.254/latest/meta-data" })).isError).toBe(true);
    expect((await mcEph.call("kulo_web", { action: "search", query: "kulo" })).isError).toBe(true);

    // LivingSummary: Main Brain + worker_project + worker_ephemeral isolation + no health/secret writes
    await capAssembly.capabilityKernel.livingSummary({ scope: "main", conversationId: 1 }, { action: "update", summary: "Global baseline pref" });
    expect((await mcProj.call("kulo_living_summary", { action: "update", summary: "Alpha schema ready", section: "decisions" })).isError).toBe(false);
    expect((await mcProj.call("kulo_living_summary", { action: "append", summary: "Alpha tests green", section: "progress" })).isError).toBe(false);
    await capAssembly.livingSummary.updateFromTurn({ projectId: projA.id, userText: "Alpha milestones", assistantText: "Ready" });

    const projRead = (await mcProj.call("kulo_living_summary", { action: "read" })).json;
    expect(projRead.scope).toBe("worker_project");
    expect(projRead.summary).toContain("Alpha schema ready");
    expect(projRead.summary).toContain("Alpha tests green");
    expect(projRead.summary).toContain("Alpha milestones");
    expect(projRead.summary).not.toContain("Global baseline pref");
    expect(await capAssembly.livingSummary.readForScope({ scope: "main", projectId: projA.id })).toBe(projRead.summary);
    const personal = await capAssembly.livingSummary.readGlobal();
    expect(personal).toContain("Global baseline pref");
    expect(personal).not.toContain("Alpha");

    const ephRead = (await mcEph.call("kulo_living_summary", { action: "read" })).json;
    expect(ephRead.scope).toBe("worker_ephemeral");
    expect(ephRead.summary).toBe("");

    const projBRead = (await mcProjB.call("kulo_living_summary", { action: "read" })).json;
    expect(projBRead.summary).toBe("");

    // Ephemeral & ReadOnly cannot write; health/secrets blocked
    expect((await mcRo.call("kulo_living_summary", { action: "update", summary: "blocked ro" })).isError).toBe(true);
    expect((await mcEph.call("kulo_living_summary", { action: "append", summary: "blocked eph" })).isError).toBe(true);
    expect((await mcProj.call("kulo_living_summary", { action: "append", summary: "HRV 54ms and 68 bpm", section: "findings" })).isError).toBe(true);
    expect((await mcProj.call("kulo_living_summary", { action: "append", summary: "Token sk-ant-api03-1234567890abcdef1234567890", section: "findings" })).isError).toBe(true);
    expect(await capAssembly.livingSummary.readProject(projA.id)).not.toContain("HRV");

    const privateMode = vi.spyOn(memory, "getExternalMemoryMode").mockReturnValue("none");
    expect((await mcProj.call("kulo_living_summary", { action: "read" })).json.summary).toBe("");
    expect((await mcProj.call("kulo_living_summary", { action: "append", summary: "Blocked write" })).isError).toBe(true);
    expect(await capAssembly.livingSummary.readProject(projA.id)).toBe(projRead.summary);
    privateMode.mockRestore();
    await hub.harness.commit(async (tx) => {
      (await tx.doc(KuloStateDoc)).tickets["T-PROJ"]!.grantRevision = projA.grantRevision + 1;
    }, BG);
    expect((await mcProj.call("kulo_living_summary", { action: "read" })).isError).toBe(true);
    expect((await mcProj.call("kulo_living_summary", { action: "update", summary: "Stale grant" })).isError).toBe(true);
    expect(await capAssembly.livingSummary.readProject(projA.id)).toBe(projRead.summary);
    await hub.harness.commit(async (tx) => {
      (await tx.doc(KuloStateDoc)).tickets["T-PROJ"]!.grantRevision = projA.grantRevision;
    }, BG);

    // Even a restored external task with allowSubagents may not create work.
    const dispSpy = vi.spyOn(hub._rt.ticketDispatch, "dispatchTicket");
    const mcDep = await startWorkerMcp("T-DEP2", wDepth.runId, wDepth.ws, true);
    const mcCyc = await startWorkerMcp("T-CYC", wCycle.runId, wCycle.ws, true);
    for (const session of [mcProj, mcDep, mcCyc]) {
      const tools = await session.list();
      expect(tools).not.toContain("kulo_memory_ingest");
      expect((await session.call("kulo_memory_ingest", { title: "fact", content: "skip" })).error?.code).toBe(-32602);
      for (const name of ["kulo_agents", "kulo_collab_call", "kulo_request_collaboration"]) {
        expect(tools).not.toContain(name);
        expect((await session.call(name, { request_id: "col-1", agent_id: "checker", goal: "Review diff" })).error?.code).toBe(-32602);
      }
    }
    expect(dispSpy).not.toHaveBeenCalled();

    // kulo_task_report: secret rejection + clean proposed_facts + staged file
    expect((await mcProj.call("kulo_task_report", {
      state: "ready", summary: "done", proposed_facts: [{ title: "Secret", content: "Bearer sk-ant-api03-1234567890abcdef1234567890" }],
    })).isError).toBe(true);
    writeFile(j(wProj.ws, "out.txt"), "artifact content");
    const rep = await mcProj.call("kulo_task_report", {
      state: "ready", summary: "Completed", files: [{ path: "out.txt" }],
      proposed_facts: [{ title: "  Note ", content: "  Uses WAL  ", category: "db" }],
    });
    expect(rep.json.recorded).toBe(true);
    expect(rep.json.stagedAssets).toHaveLength(1);
    expect((await mcProj.call("kulo_desktop", { action: "request_user", reason: "Auth" })).json).toMatchObject({ ok: true, action: "request_user", reason: "Auth" });
    // request_user is non-blocking (no handoff lock), so subsequent tool calls continue cleanly
    expect((await mcProj.call("kulo_web", { action: "search", query: "unblocked" })).isError).toBe(false);
  }, 30_000);

  it("3. Fuzzes CapabilityKernel, main-brain-tools, MainBrainWiring & 0.2.0 validators (__proto__/constructor, bad enums, oversized payloads, readOnly)", async () => {
    // 3A. CapabilityKernel fuzzing
    const envCalls: string[] = [];
    const envDesc = makeEnvDescriptor({ id: "local", name: "Local", capabilities: ["agent-browser", "agent-browser-v2", "agent-desktop"] });
    const registry = new ComputerSurfaceRegistry({
      getEnvDescriptor: (id) => (id === "local" ? envDesc : undefined),
      closeEnvSession: async () => {},
    });
    registerCleanup(() => registry.closeAll(false));
    const computerSvc = new ComputerService({
      registry, isEnabled: () => true, listEnvs: () => [envDesc], getEnvDescriptor: (id) => (id === "local" ? envDesc : undefined),
      localEnvId: "local", getHubTrustMode: () => "sandboxed", getTopicTargetDeviceId: async () => undefined,
      requestComputerUse: async (_e, req) => { envCalls.push(`${req.tool}:${req.action}`); return { ok: true, tool: req.tool, action: req.action, platform: "darwin", data: {} }; },
      markTicketDeviceStateTouched: async () => {}, redact: (s) => s,
    });
    const kernel = createCapabilityKernel({
      computer: {
        execute: (tool, args, c) => computerSvc.execute(tool, args, {
          scope: c.scope ?? "main", topicId: c.topicId ?? "root", conversationId: c.conversationId,
          ticketId: c.ticketId, workerDefaultEnvId: c.envId, readOnly: c.readOnly, actorId: c.ticketId ? `ticket:${c.ticketId}` : "main:1",
        }),
      },
      android: { hubId: () => "h", execute: vi.fn(async () => ({ status: "completed", data: {} } as never)), grantedDeviceIds: () => ["p1"] },
      skills: { snapshot: async () => ({ revision: 1, skills: [] }), read: async () => "", manage: vi.fn(async () => ({})) },
      search: { search: vi.fn(async () => ({ results: [] })), fetch: vi.fn(async () => ({ ok: true })) } as never,
      presentation: { uiShow: vi.fn(async () => ({ ok: true })) },
      readLivingSummary: () => "global",
      writeLivingSummary: vi.fn(async () => ({ ok: true })),
    });

    const protoJson = JSON.parse('{"action":"status","__proto__":{"polluted":true}}');
    const ctorObj = { action: "status", nested: { constructor: { prototype: { x: 1 } } } };
    const litProto = { action: "status", __proto__: { polluted: true } };
    const circ: any = { action: "status" }; circ.self = circ;

    for (const bad of [protoJson, ctorObj, litProto, circ, { action: "status", text: "a\0b" }]) {
      await expect(kernel.browser({ scope: "main" }, bad)).rejects.toMatchObject({ name: "CapabilityKernelError", code: "invalid_arguments" });
      await expect(kernel.desktop({ scope: "main" }, bad)).rejects.toMatchObject({ name: "CapabilityKernelError", code: "invalid_arguments" });
      await expect(kernel.web({ scope: "main" }, bad)).rejects.toMatchObject({ name: "CapabilityKernelError", code: "invalid_arguments" });
    }
    expect(envCalls).toEqual([]);
    // Invalid browser action / eval must fail BEFORE calling env
    await expect(kernel.browser({ scope: "main" }, { action: "bogus" })).rejects.toMatchObject({ code: "invalid_arguments" });
    await expect(kernel.browser({ scope: "main" }, { action: "eval", code: "1+1" })).rejects.toMatchObject({ code: "invalid_arguments" });
    await expect(kernel.browser({ scope: "main" }, { action: "evaluate", expression: "1+1" })).rejects.toMatchObject({ code: "invalid_arguments" });
    expect(envCalls).toEqual([]);

    // Invalid enums & bounds
    await expect(kernel.web({ scope: "main" }, { action: "search", query: "k", time_range: "century" })).rejects.toMatchObject({ code: "invalid_arguments" });
    await expect(kernel.web({ scope: "main" }, { action: "search", query: "k", max_results: 99 })).rejects.toMatchObject({ code: "invalid_arguments" });
    await expect(kernel.present({ scope: "main" }, { action: "bogus" })).rejects.toMatchObject({ code: "invalid_arguments" });
    await expect(kernel.livingSummary({ scope: "main" }, { action: "read", section: "invalid_sec" })).rejects.toMatchObject({ code: "invalid_arguments" });
    await expect(kernel.livingSummary({ scope: "worker", ticketId: "T-1", projectId: "P-1" }, { action: "read", ticket_id: "T-2" })).rejects.toMatchObject({ code: "capability_forbidden" });
    await expect(kernel.livingSummary({ scope: "worker" }, { action: "read" })).rejects.toMatchObject({ code: "capability_forbidden" });
    await expect(kernel.livingSummary({ scope: "worker", ticketId: "T-1" }, { action: "read", projectId: "P-1" }))
      .resolves.toMatchObject({ scope: "worker_ephemeral", summary: "" });
    await expect(kernel.livingSummary({ scope: "main", projectId: " " }, { action: "update", summary: "x" }))
      .rejects.toMatchObject({ code: "capability_forbidden" });

    // readOnly enforcement across every capability
    const roCtx = { scope: "worker" as const, ticketId: "T-1", projectId: "P-1", readOnly: true, androidDeviceIds: ["p1"] };
    await expect(kernel.browser(roCtx, { action: "click", ref: "e1" })).rejects.toMatchObject({ code: "capability_readonly" });
    await expect(kernel.browser(roCtx, { action: "tabs", tab_op: "new", url: "https://example.com" })).rejects.toMatchObject({ code: "capability_readonly" });
    await expect(kernel.browser(roCtx, { action: "press", key: "Enter" })).rejects.toMatchObject({ code: "capability_readonly" });
    await expect(kernel.desktop(roCtx, { action: "type", app: "Notes", ref: "t1", text: "hi" })).rejects.toMatchObject({ code: "capability_readonly" });
    await expect(kernel.desktop({ scope: "main" }, { action: "permissions" })).rejects.toMatchObject({ code: "capability_forbidden" });
    await expect(kernel.android(roCtx, { action: "tap", device_id: "p1", ref: "btn:1" })).rejects.toMatchObject({ code: "capability_readonly" });
    await expect(kernel.skill(roCtx, { action: "import", source: "/tmp/x" })).rejects.toMatchObject({ code: "capability_forbidden" });
    await expect(kernel.present(roCtx, { action: "ui_show", title: "x", spec_json: "{}" })).rejects.toMatchObject({ code: "capability_readonly" });
    await expect(kernel.livingSummary(roCtx, { action: "update", summary: "x" })).rejects.toMatchObject({ code: "living_summary_readonly" });
    expect((Object.prototype as any).polluted).toBeUndefined();

    // 3B. main-brain-tools & MainBrainWiring fuzzing
    const badArg = (m: string): never => { throw new MainBrainMcpDispatchError("invalid_main_brain_tool_arguments", m); };
    const h: MainBrainToolArgHelpers = {
      argsObj: (v) => v as any, reqText: (v, l, max) => (typeof v === "string" && v.trim() && v.length <= max && !v.includes("\0") ? v.trim() : badArg(l)),
      optText: (v, l, max) => (v === undefined ? undefined : h.reqText(v, l, max)),
      optBool: (v) => (v === undefined ? undefined : Boolean(v)),
      optInt: (v, l, min, max) => (v === undefined ? undefined : (typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max ? v : badArg(l))),
      optStrArr: (v) => (v as string[] | undefined), badArg,
    };
    await expect(dispatchMainBrainCapability({ web: vi.fn() }, "kulo_web", JSON.parse('{"__proto__":{"x":1}}'), {
      conversationId: 1, topicId: "root", envId: "local", inputEntryIds: [1], markPrivateHealth: () => {},
    }, h, () => badArg("u"))).rejects.toMatchObject({ code: "invalid_main_brain_tool_arguments" });
    await expect(dispatchMainBrainCapability({ web: vi.fn() }, "kulo_web", { action: "search", query: "a\0b" }, {
      conversationId: 1, topicId: "root", envId: "local", inputEntryIds: [1], markPrivateHealth: () => {},
    }, h, () => badArg("u"))).rejects.toMatchObject({ code: "invalid_main_brain_tool_arguments" });
    await expect(dispatchMainBrainSchedule({
      mainCheckins: { redact: (t) => t } as never, watchRules: {} as never,
      workspaceSnapshot: async () => ({}) as never, assistantDocSnapshot: async () => undefined, redact: (t) => t,
    }, { action: "checkin_create", title: "T", instruction: "I", schedule_kind: "bogus" }, { conversationId: 1, topicId: "root" }, h))
      .rejects.toMatchObject({ code: "invalid_main_brain_tool_arguments" });
    await expect(dispatchMainBrainMessages({
      ledger: {} as never, larkConnector: {} as never, sparkMail: {} as never, proposeDecisionCard: async () => ({}) as never, redact: (t) => t,
    }, { action: "bogus_msg_act" }, { conversationId: 1 }, h)).rejects.toMatchObject({ code: "invalid_main_brain_tool_arguments" });

    const dispatcher = createMainBrainMcpDispatcher({
      authorizeToolCall: ({ turnToken }) => (turnToken === "valid-tok" ? {
        conversationId: 1, topicId: "root", inputEntryIds: [1], envId: "local", markPrivateHealth: () => {},
      } : undefined),
      dispatchTicketForModel: async () => ({}) as never, stopTicket: async () => ({}) as never,
      listTickets: async () => ({ big: "x".repeat(MAIN_BRAIN_MCP_RESULT_MAX_BYTES + 100) }),
      memoryRecall: async () => ({ ok: true }), memoryRetain: async () => ({ ok: true }), historySearch: async () => ({ ok: true }), redact: (t) => t,
    });
    await expect(dispatcher({ scopeKind: "main", envId: "local", conversationId: 1, turnToken: "bad", name: "kulo_tasks", args: { action: "status" } } as never))
      .rejects.toMatchObject({ code: "main_brain_scope_invalid" });
    await expect(dispatcher({ scopeKind: "main", envId: "local", conversationId: 1, turnToken: "valid-tok", name: "kulo_tasks", args: { action: "status" } } as never))
      .rejects.toMatchObject({ code: "main_brain_result_too_large" });

    // 3C. @kulo/protocol & 0.2.0 validators fuzzing
    const baseDelta: ExternalAgentStreamDelta = {
      envId: "local", runId: "run-1", taskId: "task-1", runEpoch: 1, sequence: 1,
      state: "running", textDelta: "ok", event: { sequence: 1, at: Date.now(), type: "message", text: "ok" },
    };
    expect(isValidExternalStreamDelta(baseDelta)).toBe(true);
    for (const badDelta of [
      null, [], "str",
      JSON.parse('{"envId":"local","runId":"r","taskId":"t","runEpoch":1,"sequence":1,"__proto__":{"p":1}}'),
      { ...baseDelta, constructor: "evil" },
      { ...baseDelta, extraKey: true },
      { ...baseDelta, envId: "../escape" },
      { ...baseDelta, state: "hacked" },
      { ...baseDelta, sequence: -1 },
      { ...baseDelta, runEpoch: -2 },
      { ...baseDelta, textDelta: "a".repeat(256_001) },
      { ...baseDelta, thinkingDelta: "a".repeat(128_001) },
      { ...baseDelta, error: "e".repeat(4_001) },
      { ...baseDelta, sessionId: "s".repeat(513) },
    ]) {
      expect(isValidExternalStreamDelta(badDelta)).toBe(false);
    }

    for (const badProv of [null, undefined, 42, "", "codex", "acp:", "acp:__proto__", "acp:constructor", "acp:grok-bot", "acp:dots", "acp:unknown"]) {
      expect(parseMainBrainProviderId(badProv)).toBeUndefined();
    }
    for (const kind of EXTERNAL_AGENT_KINDS) {
      expect(mainBrainPostureForKind(kind)).toBe(kind === "hermes" || kind === "openclaw" ? "federated_os" : "isolated_brain");
      if (isSupportedExternalAgentKind(kind)) expect(parseMainBrainProviderId(`acp:${kind}`)).toBe(kind);
      else expect(parseMainBrainProviderId(`acp:${kind}`)).toBeUndefined();
    }

    const arbIn = (over: Partial<CapabilityArbitrationInput>): CapabilityArbitrationInput => ({
      kind: "codex", posture: "isolated_brain", scope: "worker_project",
      promptCapabilities: { image: true }, nativeWebSearch: false, nativeBrowser: false,
      host: { browserEnabled: true, desktopEnabled: true, androidOnline: true, memoryEnabled: true, hasConnections: true, allowCollab: true, hasSkills: true },
      ...over,
    });
    for (const scope of ["main", "worker_project", "worker_ephemeral"] as const) {
      for (const kind of ["claude-code", "codex", "hermes", "openclaw", "dsh", "antigravity"] as const) {
        const inp = arbIn({ kind, posture: mainBrainPostureForKind(kind), scope });
        const r1 = arbitrateCapabilities(inp);
        expect(r1).toEqual(arbitrateCapabilities(inp));
        expect(new Set(r1.enabledMcpTools).size).toBe(r1.enabledMcpTools.length);
        if (scope === "worker_ephemeral") {
          expect(r1.enabledMcpTools).not.toContain("kulo_memory_recall");
          expect(r1.enabledMcpTools).not.toContain("kulo_memory_ingest");
        }
        if (scope === "worker_project") expect(r1.enabledMcpTools).not.toContain("kulo_memory_ingest");
      }
    }
  });

  it("4. Main Brain dispatch fixes: member routing, project binding, staged diff/apply, inline delivery, worker auto-perm & prelaunch reject", async () => {
    const dir = useTempDir("kulo-020-dispatch-");
    const projDir = j(dir, "proj-alpha");
    const subDir = j(projDir, "packages", "api");
    fs.mkdirSync(subDir, { recursive: true });
    writeFile(j(projDir, "app.ts"), "export const v = 1;\n");
    const outsideDir = useTempDir("kulo-020-outside-");

    const cap = captureHandlers();
    const fx = await createHubFixture({
      enableLocalEnv: true,
      config: {
        inlineDispatchWaitMs: 5_000,
        maxConcurrentWorkers: 8,
        roles: {
          ...defaultRolePresets(),
          "ext-default": {
            id: "ext-default", label: "Default Codex", whenToUse: "default coding", prompt: "code", enabled: true,
            externalClientId: "codex:local",
            dispatchPolicy: { defaultFor: ["coding"] },
            external: { kind: "codex", envId: "local", verifiedAt: 1 },
          },
          "ext-alt": {
            id: "ext-alt", label: "Alt OpenCode", whenToUse: "alt", prompt: "alt", enabled: true,
            externalClientId: "opencode:local",
            external: { kind: "opencode", envId: "local", verifiedAt: 1 },
          },
        },
      },
      orchestrator: () => textTurn("ok"),
    });
    const { hub } = fx;
    await setExecutionTrustMode(hub, "sandboxed");
    await hub.harness.commit(async (tx) => {
      const cfg = await tx.doc(KuloSettingsDoc);
      cfg.externalClients = {
        "codex:local": { id: "codex:local", kind: "codex", envId: "local", verifiedAt: 1, models: [], updatedAt: 1 },
        "opencode:local": { id: "opencode:local", kind: "opencode", envId: "local", verifiedAt: 1, models: [{ id: "test-oc", name: "OC" }], updatedAt: 1 },
        "antigravity:local": { id: "antigravity:local", kind: "antigravity", envId: "local", label: "Agy Local", verifiedAt: 1, models: [{ id: "test-agy", name: "AGY" }], updatedAt: 1 },
      };
      cfg.model.mainBrain = { provider: "acp:antigravity", clientId: "antigravity:local", modelId: "test-agy", thinkingLevel: "medium" };
    }, BG);
    await hub._applyLiveSettings((await hub.harness.snapshot(KuloSettingsDoc, BG))!, BG);

    const alt = await hub.collaboration.saveAgent({
      name: "Editor", instructions: "Maintains test code\nPrivate second line", memory: "private-only",
      assistant: { defaultModel: "", thinkingLevel: "medium", mainBrain: {
        provider: "acp:opencode", clientId: "opencode:local", modelId: "test-oc", thinkingLevel: "medium",
      } },
    });
    const proj = await hub.projects.create({ commandId: "p-disp-1", name: "Alpha", deviceId: "local", workspaceDir: projDir }, BG);
    const localRoot = hub.envManager.getEnvDescriptor("local")!.rootDir!;
    const managedSub = j(localRoot, "scratch-work");
    fs.mkdirSync(managedSub, { recursive: true });

    let mode: "fast_ready" | "slow" | "prelaunch_reject" | "perm_auto" = "slow";
    const respondedPerms: Array<{ runId: string; permissionId: string; choiceId: string }> = [];
    const stagedDiffSummary = {
      digest: "a".repeat(64),
      hasChanges: true, added: ["new.ts"], modified: ["app.ts"], deleted: [], conflictFiles: [],
      unifiedPreview: "--- a/app.ts\n+++ b/app.ts\n-export const v = 1;\n+export const v = 2;\n", truncated: false,
    };
    const stagedDiffDetail = { ...stagedDiffSummary, diff: stagedDiffSummary.unifiedPreview };
    const runs = new Map<string, any>();
    const snapshot = async (id: string) => (await hub.harness.snapshot(KuloStateDoc, BG))!.tickets[id]!;
    vi.spyOn(hub.envManager, "requestExternalAgent").mockImplementation(async (_envId, req) => {
      if (req.operation === "run") {
        if (mode === "prelaunch_reject") {
          throw new Error("Previous execution cleanup is pending for this workspace");
        }
        const stagedCloneDir = j((await snapshot(req.taskId)).scratchDir!, "staged");
        const run: any = {
          id: req.requestId, taskId: req.taskId, runEpoch: req.runEpoch, kind: req.binding.kind, confirmedModelId: req.modelId,
          state: mode === "fast_ready" ? "completed" : mode === "perm_auto" ? "waiting" : "running",
          text: mode === "fast_ready" ? "Fast inline worker answer" : "",
          events: [],
          permissions: mode === "perm_auto" ? [{
            id: "perm-in-scope",
            title: "Edit app.ts",
            toolKind: "edit",
            locations: [j(stagedCloneDir, "app.ts")],
            choices: [
              { id: "allow-once", label: "Allow once", kind: "allow_once" },
              { id: "reject-once", label: "Reject", kind: "reject_once" },
            ],
          }] : [],
          stagedCwd: req.workspaceMode === "staged" ? stagedCloneDir : undefined,
          stagedDiff: req.workspaceMode === "staged" ? stagedDiffSummary : undefined,
          nextSequence: 2, quiescent: mode === "fast_ready",
        };
        runs.set(run.id, run);
        return { type: "run", run };
      }
      if (req.operation === "inspect") {
        const cur = runs.get(req.runId);
        if (!cur) throw new Error("Run not found");
        return { type: "run", run: cur };
      }
      if (req.operation === "respond") {
        respondedPerms.push({ runId: req.runId, permissionId: req.permissionId, choiceId: req.choiceId });
        const cur = runs.get(req.runId);
        if (cur) {
          cur.permissions = [];
          cur.state = "completed";
          cur.text = "Resolved in-scope permission cleanly";
          cur.quiescent = true;
        }
        return { type: "run", run: cur };
      }
      if (req.operation === "diff") return { type: "diff", diff: stagedDiffDetail };
      if (req.operation === "apply") {
        return { type: "apply", applied: { appliedAdded: ["new.ts"], appliedModified: ["app.ts"], appliedDeleted: [], cleanedUp: true } };
      }
      if (req.operation === "close" || req.operation === "cancel") return { type: "ok" };
      throw new Error(`Unexpected op ${req.operation}`);
    });

    const convId = Number(hub.rootConversation.id);
    await (await hub.rootConversation.submit({
      type: "write", requestId: "seed-dispatch-1",
      entry: { kind: KuloUserEntry.kind, data: { kuloContentVersion: 1, text: "implement changes", attachments: [], requestId: "seed-dispatch-1", createdAt: Date.now() }, model: [{ role: "user", content: "implement changes", timestamp: Date.now() }] } as never,
    }, BG)).wait(BG);
    const seed = Number((await hub.rootConversation.entries({ order: "descending" }, 1, undefined, BG)).items[0]!.id);
    const turnToken = "tok-dispatch-fixes";
    vi.spyOn(hub._rt.mainBrain!.runner, "authorizeToolCall").mockImplementation((scope) =>
      scope.turnToken === turnToken ? { conversationId: convId, topicId: "root", inputEntryIds: [seed], envId: "local", markPrivateHealth: () => {} } : undefined,
    );
    const mbMcp = await startMainBrainMcp({
      runId: "mb-disp", taskId: "mb-disp", runEpoch: 1, cwd: dir,
      conversationId: convId, turnToken,
      handler: (inv) => cap.getMb()({ ...inv, envId: "local" }),
    });
    registerCleanup(() => mbMcp.close());
    const cli = mcpClient(mbMcp.server.url, mbMcp.server.headers[0]!.value);

    // 4A. Get the eligible member on demand, with neither private notes nor connection details.
    const directory = await cli.call("kulo_tasks", { action: "members" });
    expect(directory.json.members).toEqual([{
      id: alt.id, name: "Editor", duty: "Maintains test code",
      available: true, execution: "external", capabilities: ["external_tools", "android"],
    }]);
    expect(directory.json.self).toEqual({ available: true, execution: "external", capabilities: ["external_tools", "android"] });
    expect(directory.text).not.toMatch(/private-only|second line|opencode:local|test-oc/);
    const legacy = await cli.call("kulo_dispatch", { goal: "Update helper function", member_id: alt.id, project_id: proj.id });
    expect(legacy.result).toMatchObject({ isError: true, structuredContent: { side_effect: false } });
    expect(Object.keys((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets)).toHaveLength(0);
    const own = await cli.call("kulo_dispatch", { project_id: proj.id });
    expect(own.isError, own.text).toBe(false);
    expect(own.json.task_id).toBe(own.json.ticket.id);
    expect(own.json.background_running).toBe(true);
    expect(await snapshot(own.json.task_id)).toMatchObject({
      memberExecution: { memberId: "kulo", authorId: "kulo", mode: "self" },
      executionRoute: { kind: "own", sourceEntryIds: [seed] },
      externalExecution: { clientId: "antigravity:local", modelId: "test-agy", allowSubagents: false },
    });

    // 4B. A raw connection / legacy role is never an agent and cannot override a model.
    for (const old of [{ agent: "ext-alt" }, { agent: "antigravity:local" }, { member_id: alt.id, model_id: "test-agy" }, { member_id: "ext-default" }]) {
      expect((await cli.call("kulo_dispatch", { goal: "No-op", ...old })).isError).toBe(true);
    }
    expect(Object.keys((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets)).toHaveLength(1);
    for (const action of ["inspect", "diff", "apply", "steer", "stop"]) {
      const missing = await cli.call("kulo_tasks", { action });
      expect(missing.isError).toBe(true);
      expect(missing.text).toContain("task_id");
    }
    const status = await cli.call("kulo_tasks", { action: "status" });
    expect(status.json.tickets[0].task_id).toBe(own.json.task_id);

    // An explicit manual assignment still uses the member’s selected client.
    const manual = await hub.dispatchTicket({ commandId: "manual-editor", title: "Update helper function", goal: "Edit helper", scope: "code",
      memberId: alt.id, originConversationId: convId, workspaceMode: "read_only" }, BG);
    expect(await snapshot(manual.id)).toMatchObject({
      memberExecution: { memberId: alt.id, authorId: "kulo", mode: "delegated" },
      externalExecution: { clientId: "opencode:local", modelId: "test-oc", allowSubagents: false },
    });
    await hub.stopTicket(manual.id, "manual binding checked", BG);

    // 4C. Even coding defaults to the speaker when no member is selected.
    const dInf = await cli.call("kulo_dispatch", {
      goal: "Implement unit test suite", task_kind: "general", project_id: proj.id, inline_wait_ms: 0,
    });
    expect(dInf.isError, dInf.text).toBe(false);
    expect((await snapshot(dInf.json.task_id)).memberExecution).toMatchObject({ memberId: "kulo", mode: "self" });

    // 4D. Bind projects by ID, validate mode and reject all raw paths, including authorized subdirectories.
    const dWsProj = await cli.call("kulo_dispatch", {
      goal: "Edit api route", project_id: proj.id, workspace_mode: "staged", inline_wait_ms: 0,
    });
    expect(dWsProj.isError).toBe(false);
    expect(dWsProj.json.ticket.projectId).toBe(proj.id);

    const dWsDirectSandboxed = await cli.call("kulo_dispatch", {
      goal: "Edit directly", project_id: proj.id, workspace_mode: "direct", inline_wait_ms: 0,
    });
    expect(dWsDirectSandboxed.isError).toBe(true);
    expect(dWsDirectSandboxed.text).toMatch(/staged|direct/);

    const dWsManaged = await cli.call("kulo_dispatch", {
      goal: "Write temp output", workspace_dir: managedSub, inline_wait_ms: 0,
    });
    expect(dWsManaged.isError).toBe(true);
    expect(dWsManaged.text).toContain("project_id");
    expect((await cli.call("kulo_dispatch", { goal: "No-op", workspace_dir: subDir })).isError).toBe(true);
    const scratch = await cli.call("kulo_dispatch", {
      goal: "Write temp output", inline_wait_ms: 0,
    });
    expect(scratch.isError, scratch.text).toBe(false);
    expect(scratch.json.ticket.workspaceDir).not.toBe(managedSub);

    const dWsOutside = await cli.call("kulo_dispatch", {
      goal: "Write outside", workspace_dir: outsideDir, inline_wait_ms: 0,
    });
    expect(dWsOutside.isError).toBe(true);
    expect(dWsOutside.text).toContain("project_id");

    const dWsProtected = await cli.call("kulo_dispatch", {
      goal: "Read ssh", workspace_dir: "/Users/demo/.ssh", read_only: true, inline_wait_ms: 0,
    });
    expect(dWsProtected.isError).toBe(true);

    // 4E. kulo_tasks diff & apply actions + merge confirmation redline (ask_user=true)
    const stagedTid = dWsProj.json.ticket.id as string;
    await hub.harness.commit(async (tx) => {
      const tk = (await tx.doc(KuloStateDoc)).tickets[stagedTid]!;
      tk.status = "ready";
      delete tk.waiting;
      tk.externalExecution = {
        ...tk.externalExecution!,
        runId: "r-staged-1",
        workspaceMode: "staged",
        stagedCwd: j(tk.scratchDir!, "staged"),
        stagedDiff: stagedDiffSummary,
      };
    }, BG);
    const diffRes = await cli.call("kulo_tasks", { action: "diff", task_id: stagedTid, file_path: "app.ts" });
    expect(diffRes.isError).toBe(false);
    expect(diffRes.json.diff).toContain("export const v = 2");

    const askRes = await cli.call("kulo_tasks", { action: "apply", task_id: stagedTid, ask_user: true });
    expect(askRes.isError).toBe(false);
    expect(askRes.json.status).toBe("awaiting_user_confirmation");
    expect(askRes.json.message).toContain(`kulo_tasks(action='apply', task_id="${stagedTid}")`);

    const applyRes = await cli.call("kulo_tasks", { action: "apply", task_id: stagedTid });
    expect(applyRes.isError).toBe(false);
    expect(applyRes.json.status).toBe("awaiting_user_confirmation");
    expect(applyRes.json.requestId).toBe(askRes.json.requestId);
    expect(applyRes.json.appliedModified).toBeUndefined();

    // Clear earlier slow tickets so 4F/4G/4H have immediate free slots and no write conflicts on proj.id
    for (const tid of [own.json.ticket.id, dInf.json.ticket.id, scratch.json.ticket.id]) {
      await hub.stopTicket(tid, "cleanup before inline test", BG).catch(() => {});
    }

    // 4F. Bounded inline delivery for fast external worker + zero duplicate relay entry
    mode = "fast_ready";
    const beforeRelays = (await hub.rootConversation.entries({}, 200, undefined, BG)).items.filter((e) => WorkerRelayEntry.is(e)).length;
    const dInline = await cli.call("kulo_dispatch", {
      goal: "Quick check", read_only: true, inline_wait_ms: 4_000,
    });
    expect(dInline.isError).toBe(false);
    const inlineTicket = await snapshot(dInline.json.task_id);
    expect(inlineTicket.memberExecution?.mode).toBe("self");
    expect(inlineTicket.inlineResult).toMatchObject({ summary: "Fast inline worker answer", deliverable: "Fast inline worker answer" });
    expect(dInline.json.inline_delivery).toMatchObject({ state: "ready", summary: "Fast inline worker answer" });
    expect(dInline.json.inline_delivery).not.toHaveProperty("deliverable");
    const afterRelays = (await hub.rootConversation.entries({}, 200, undefined, BG)).items.filter((e) => WorkerRelayEntry.is(e)).length;
    expect(afterRelays).toBe(beforeRelays);

    // 4G. In-scope worker permission auto-resolves without waking cold Main Brain or creating confirmation card
    const proj2Dir = j(dir, "proj-beta");
    fs.mkdirSync(proj2Dir, { recursive: true });
    const proj2 = await hub.projects.create({ commandId: "p-disp-2", name: "Beta", deviceId: "local", workspaceDir: proj2Dir }, BG);
    mode = "perm_auto";
    const enqueueRelaySpy = vi.spyOn(hub._rt.mainBrain!.runner, "enqueueRelay");
    const dPerm = await cli.call("kulo_dispatch", {
      goal: "Edit app.ts in project", project_id: proj2.id, inline_wait_ms: 4_000,
    });
    expect(dPerm.isError).toBe(false);
    expect(dPerm.json.inline_delivery?.summary).toBe("Resolved in-scope permission cleanly");
    expect(respondedPerms.some((r) => r.permissionId === "perm-in-scope" && r.choiceId === "allow-once")).toBe(true);
    expect(enqueueRelaySpy).not.toHaveBeenCalled();

    // Pure policy checks for worker permission safety redlines
    const sampleTicket = (await hub.harness.snapshot(KuloStateDoc, BG))!.tickets[dPerm.json.ticket.id]!;
    const stagedCloneDir = j(sampleTicket.scratchDir!, "staged");
    expect(evaluateInScopeWorkerPermission(sampleTicket, {
      id: "p-exec", title: "Run rm -rf", toolKind: "execute", locations: [j(stagedCloneDir, "app.ts")],
      choices: [{ id: "allow-once", label: "Allow once", kind: "allow_once" }],
    })).toBeUndefined();
    expect(evaluateInScopeWorkerPermission(sampleTicket, {
      id: "p-ssh", title: "Read key", toolKind: "read", locations: ["/Users/demo/.ssh/id_ed25519"],
      choices: [{ id: "allow-once", label: "Allow once", kind: "allow_once" }],
    })).toBeUndefined();
    expect(evaluateInScopeWorkerPermission(sampleTicket, {
      id: "p-env", title: "Edit .env", toolKind: "edit", locations: [j(stagedCloneDir, ".env")],
      choices: [{ id: "allow-once", label: "Allow once", kind: "allow_once" }],
    })).toBeUndefined();
    expect(evaluateInScopeWorkerPermission(sampleTicket, {
      id: "p-always-only", title: "Read file", toolKind: "read", locations: [j(proj2.workspaceDir, "app.ts")],
      choices: [{ id: "allow-always", label: "Always", kind: "allow_always" }],
    })).toBeUndefined();
    expect(evaluateInScopeWorkerPermission({ ...sampleTicket, readOnly: true }, {
      id: "p-ro-edit", title: "Edit file", toolKind: "edit", locations: [j(stagedCloneDir, "app.ts")],
      choices: [{ id: "allow-once", label: "Allow once", kind: "allow_once" }],
    })).toBeUndefined();
    expect(evaluateInScopeWorkerPermission(sampleTicket, {
      id: "p-live-in-staged", title: "Edit live proj while staged", toolKind: "edit", locations: [j(proj2.workspaceDir, "app.ts")],
      choices: [{ id: "allow-once", label: "Allow once", kind: "allow_once" }],
    })).toBeUndefined();
    expect(evaluateInScopeWorkerPermission(sampleTicket, {
      id: "p-think", title: "Plan", toolKind: "think",
      choices: [{ id: "allow-once", label: "Allow once", kind: "allow_once" }],
    })).toBe("allow-once");

    // Fallback helper also auto-resolves an in-scope permission instead of hanging on a headless UI card
    await hub.harness.commit(async (tx) => {
      const tk = (await tx.doc(KuloStateDoc)).tickets[dPerm.json.ticket.id]!;
      tk.status = "running";
      delete tk.waiting;
      tk.externalExecution = {
        ...tk.externalExecution!,
        runId: "r-fallback-1",
        pendingPermissions: [{
          id: "perm-fb-in-scope", title: "Read app.ts", toolKind: "read", locations: [j(proj2.workspaceDir, "app.ts")],
          choices: [{ id: "allow-once", label: "Allow once", kind: "allow_once" }],
        }],
      };
    }, BG);
    runs.set("r-fallback-1", {
      id: "r-fallback-1", taskId: dPerm.json.ticket.id, runEpoch: 1, kind: "antigravity",
      state: "waiting", text: "", events: [], permissions: [], nextSequence: 3, quiescent: false,
    });
    // Replacing a run id cannot reopen a settled inline delivery or authorize its permission.
    expect(await ensureExternalPermissionUserFallback(hub, {
      ticketId: dPerm.json.ticket.id, permissionId: "perm-fb-in-scope", runEpoch: 1, conversationId: convId,
    }, BG)).toBe(false);
    expect(respondedPerms.some((r) => r.permissionId === "perm-fb-in-scope")).toBe(false);
    await hub.harness.commit(async (tx) => {
      const tk = (await tx.doc(KuloStateDoc)).tickets[dPerm.json.ticket.id]!;
      delete tk.finalRelay;
      delete tk.finalRelayPending;
      delete tk.deliveryClaim;
    }, BG);
    expect(await ensureExternalPermissionUserFallback(hub, {
      ticketId: dPerm.json.ticket.id, permissionId: "perm-fb-in-scope", runEpoch: 1, conversationId: convId,
    }, BG)).toBe(true);
    expect(respondedPerms.some((r) => r.permissionId === "perm-fb-in-scope" && r.choiceId === "allow-once")).toBe(true);

    // 4H. Deterministic prelaunch rejection clears runId and fails cleanly with real error (not "Run not found" / stuck waiting)
    mode = "prelaunch_reject";
    const dRej = await cli.call("kulo_dispatch", {
      goal: "Trigger prelaunch conflict", read_only: true, inline_wait_ms: 0,
    });
    expect(dRej.isError).toBe(false);
    const rejTid = dRej.json.ticket.id as string;
    await waitFor(async () => {
      const tk = (await hub.harness.snapshot(KuloStateDoc, BG))?.tickets[rejTid];
      return tk?.status === "failed";
    }, 5_000);
    const failedTk = (await hub.harness.snapshot(KuloStateDoc, BG))!.tickets[rejTid]!;
    expect(failedTk.latestReport?.summary).toContain("Previous execution cleanup is pending");
    expect(failedTk.latestReport?.summary).not.toContain("Run not found");
    expect(failedTk.externalExecution?.runId).toBeUndefined();

    // 4I. ACP Main Brain prompt formatting emits zero stale legacy tool names & avoids duplicate livingSummary
    const stagedRelay = formatWorkerRelayMessage({
      ticketId: "T-0099", title: "Edit", role: "ext-alt", acpMainBrain: true,
      report: {
        state: "ready", summary: "Done", at: 1,
        overflowAsset: { id: "ov-1", name: "o.md", size: 10, totalChars: 10 },
        attachments: [{ id: "att-1", name: "a.png", kind: "image", mimeType: "image/png", size: 10 }],
      },
      stagedLines: formatStagedDiffRelayLines(stagedDiffSummary, { acpMainBrain: true, ticketId: "T-0099" }),
    });
    for (const stale of ["kulo_inspect_staged_diff", "kulo_apply_staged_changes", "kulo_inspect_asset", "kulo_publish_asset", "kulo_steer"]) {
      expect(stagedRelay).not.toContain(stale);
    }
    expect(stagedRelay).toContain('kulo_tasks(action="diff", task_id="T-0099")');
    expect(stagedRelay).toContain('kulo_tasks(action="apply", task_id="T-0099")');
    expect(stagedRelay).toContain('kulo_present(action="inspect_asset"');
    expect(stagedRelay).toContain('kulo_present(action="publish_asset"');

    const connMsg = formatConnectionRequestMessage('{"requestId":"r1"}', { acpMainBrain: true });
    expect(connMsg).toContain('kulo_connections(action="decide"');
    expect(connMsg).not.toContain("kulo_connection_decide");

    const mediaMsg = formatMediaRelayMessage({
      acpMainBrain: true,
      jobs: [{ jobId: "j1", operationId: "op1", modelId: "m1", kind: "image", status: "completed", assetIds: ["a1"] }],
    });
    expect(mediaMsg).toContain('kulo_present(action="publish_asset")');
    expect(mediaMsg).toContain('kulo_present(action="inspect_asset"');
    expect(mediaMsg).not.toContain("kulo_publish_asset");
    expect(mediaMsg).not.toContain("kulo_inspect_asset");

    const workerRunReq = buildExternalAgentRunRequest({
      ticket: sampleTicket, runEpoch: 1, runId: "r-ls-1", isResumingNativeSession: false,
      materialized: [], hasConnections: false, memoryEnabled: false,
      envCapabilities: ["external-agent-structured-dispatch-v1"],
      livingSummary: "Unique Living Summary Marker",
    });
    expect(workerRunReq.prompt).not.toContain("Unique Living Summary Marker");
    const historical = buildExternalAgentRunRequest({
      ticket: { ...sampleTicket, memberExecution: undefined }, runEpoch: 1, runId: "r-old", isResumingNativeSession: false,
      materialized: [], hasConnections: false, memoryEnabled: true, livingSummary: "Historical scope",
    });
    expect(historical.prompt.split("Historical scope")).toHaveLength(2);
    expect(workerRunReq.livingSummary).toBeUndefined();
  });

  it("5. Verifies canonical @kulo/protocol schema parity across MCP (Main/Worker) and Pi computer tools", () => {
    const piTools = createComputerUseTools({ execute: async () => ({ ok: true }) });
    const piByName = new Map(piTools.map((t) => [t.name, t]));
    const mainByName = new Map(MAIN_BRAIN_MCP_TOOLS.map((t) => [t.name, t]));
    const workerByName = new Map(EXTERNAL_AGENT_MCP_TOOLS.map((t) => [t.name, t]));

    const specs = [
      { name: "kulo_browser", actions: KULO_BROWSER_ACTIONS, schema: KULO_BROWSER_TOOL_SCHEMA },
      { name: "kulo_desktop", actions: KULO_DESKTOP_ACTIONS, schema: KULO_DESKTOP_TOOL_SCHEMA },
    ] as const;

    for (const { name, actions, schema } of specs) {
      const mainTool = mainByName.get(name)!;
      const workerTool = workerByName.get(name)!;
      const piTool = piByName.get(name)!;
      expect(mainTool).toBeDefined();
      expect(workerTool).toBeDefined();
      expect(piTool).toBeDefined();

      // Main & Worker MCP consume the exact same canonical schema from @kulo/protocol
      expect(mainTool.inputSchema.properties!.action!.enum).toEqual([...actions]);
      expect(workerTool.inputSchema.properties!.action!.enum).toEqual([...actions]);
      expect(Object.keys(mainTool.inputSchema.properties!).sort()).toEqual(Object.keys(schema.properties).sort());
      expect(Object.keys(workerTool.inputSchema.properties!).sort()).toEqual(Object.keys(schema.properties).sort());

      // Pi tool exposes exact same action enum and property set (minus snake/camel normalization handled in protocol)
      const piParams = (piTool.parameters as unknown as { properties: Record<string, { enum?: string[] }> }).properties;
      expect(piParams.action?.enum).toEqual([...actions]);
      expect(Object.keys(piParams).sort()).toEqual(Object.keys(schema.properties).sort());

      // Forbidden legacy / unsafe actions must never appear
      for (const banned of ["eval", "evaluate", "handoff", "complete_handoff", "acquire", "release", "transfer"]) {
        expect(actions).not.toContain(banned);
      }
    }
    expect(piByName.has("kulo_computer_handoff")).toBe(false);
    expect(mainByName.has("kulo_computer_handoff")).toBe(false);
    expect(workerByName.has("kulo_computer_handoff")).toBe(false);
  });
});
