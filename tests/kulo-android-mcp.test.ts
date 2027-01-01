import { describe, expect, it, vi } from "vitest";
import { ANDROID_ACTIONS, type AndroidRequest, type AndroidResult, type TicketRecord } from "@kulo/protocol";
import { startExternalAgentMcp, startMainBrainMcp, type LoopbackMcpServer } from "../packages/env/src/loopback-mcp-server.js";
import { createHubCapabilityAssembly } from "../packages/hub/src/core/hub-capabilities-wiring.js";
import { createMainBrainMcpDispatcher } from "../packages/hub/src/main-brain-wiring.js";
import { TicketExternalRuntime } from "../packages/hub/src/ticket-reconciler.js";
import { createCapabilityKernel } from "../packages/hub/src/capability-kernel.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";

const tap = { action: "tap", ref: "s1:2" };
const screen = { action: "screen" };
function client(mcp: LoopbackMcpServer, echo = true) {
  let session: string | null = null;
  async function rpc(method: string, id: number, params?: unknown) {
    const response = await fetch(mcp.server.url, {
      method: method === "DELETE" ? method : "POST",
      headers: {
        authorization: mcp.server.headers[0]!.value, "content-type": "application/json",
        ...(session && echo && method !== "initialize" && { "Mcp-Session-Id": session }),
      },
      body: method === "DELETE" ? undefined : JSON.stringify({ jsonrpc: "2.0", method, id, params }),
    });
    if (method === "initialize") session = response.headers.get("mcp-session-id");
    const body = await response.text();
    const msg = body ? JSON.parse(body) : {};
    return {
      status: response.status, sessionIssued: Boolean(session),
      ok: response.ok && !msg.error && !msg.result?.isError,
      text: String(msg.error?.message ?? msg.result?.content?.[0]?.text ?? ""),
      actions: msg.result?.tools?.find((tool: { name: string }) => tool.name === "kulo_android")?.inputSchema.properties.action.enum,
    };
  }
  return {
    init: () => rpc("initialize", 0, { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "agent", version: "1" } }),
    actions: async () => (await rpc("tools/list", 1)).actions,
    close: () => rpc("DELETE", 0),
    call: (id: number, args: Record<string, unknown> = tap) => rpc("tools/call", id, { name: "kulo_android", arguments: args }),
  };
}

function receipt(r: AndroidRequest): AndroidResult {
  return { version: 1, status: "completed", action: r.action, ticketId: r.ticketId, runEpoch: r.runEpoch, operationId: r.operationId };
}

async function open(kind: "main" | "task") {
  const cwd = useTempDir("kulo-android-mcp-");
  const ticket = {
    id: "T-1", commandId: "cmd-1", title: "Check", goal: "Check", scope: "sample", role: "agent", status: "running",
    envId: "local", workspaceDir: "", readOnly: false, executionDomain: "android", androidDeviceIds: ["p1"],
    workerConversationId: 2, originConversationId: 1, originTopicId: "root", runEpoch: 1, createdAt: 1, updatedAt: 1,
    executionVersion: "member-v1", memberExecution: { version: 1, sourceEntryId: 1, memberId: "agent", name: "Sample", authorId: "kulo", mode: "delegated" },
    externalExecution: { runId: "run-1", binding: { kind: "cursor", envId: "local", verifiedAt: 1 }, allowSubagents: false, children: {}, workspaceMode: "direct" },
  } as TicketRecord;
  const phone = { id: "p1", name: "Phone", platform: "android", executionKind: "native-device", online: true,
    capabilities: ["android-device"], android: { enabled: true, paused: false, grants: ["observe", "control"] } };
  const phones = [phone];
  const effects = new Set<string>();
  let drop = false;
  const send = vi.fn(async (_device: string, req: AndroidRequest) => {
    if (req.action === "tap") effects.add(req.operationId);
    if (drop) { drop = false; throw new Error("lost reply"); }
    return receipt(req);
  });
  const member = { id: "agent", topicId: "direct", enabled: true };
  const deps = {
    stateDir: cwd, harness: { snapshot: async () => ({
      tickets: { [ticket.id]: structuredClone(ticket) },
      workspaceAgents: { agent: { ...member } },
      conversationToTopic: { "1": "root", "3": "direct" },
      topics: { root: { id: "root", conversationId: 1 }, direct: { id: "direct", conversationId: 3 } },
    }) },
    envManager: { localEnvId: "local", listEnvs: () => phones, requestAndroid: send },
    computer: { settings: { browserEnabled: false, desktopEnabled: false }, service: { hasAnyOnlineCapableComputer: () => false } },
    settingsStore: { getExecutionTrustMode: () => "sandboxed", getRoles: () => ({}), getExternalClients: () => ({}) },
    memoryRuntime: { builtinMemory: { isEffectiveActive: () => true, isSharedEffectiveActive: () => true } },
    getAndroidHubId: () => "hub-1", redact: (text: string) => text,
  };
  const caps = createHubCapabilityAssembly(deps as never);
  const turn = { conversationId: 1, topicId: "root", inputEntryIds: [1], envId: "local", markPrivateHealth: () => {}, androidCalls: new Map() };
  const dispatch = createMainBrainMcpDispatcher({ authorizeToolCall: () => turn, capabilities: caps.mainBrainCapabilities, redact: deps.redact } as never);
  const runtime = new TicketExternalRuntime({ ...deps, connectionManager: { redact: deps.redact }, capabilities: caps.externalWorkerCapabilities,
    isCapabilityToolAllowed: caps.isExternalWorkerToolAllowed, resolveEnabledMcpTools: caps.resolveExternalWorkerMcpTools } as never);
  const handle = runtime.createToolHandler();
  const mcp = kind === "task" ? await startExternalAgentMcp({
    runId: "run-1", taskId: ticket.id, runEpoch: 1, cwd, allowSubagents: false, hasConnections: false, memoryEnabled: false,
    ...caps.getCapabilityFlags(ticket), enabledTools: caps.resolveExternalWorkerMcpTools(ticket), handler: inv => handle({ ...inv, envId: "local" }),
  }) : await startMainBrainMcp({
    runId: "r-2", taskId: "main-brain-conv-1", runEpoch: 1, cwd, conversationId: 1, turnToken: "fixture", enabledTools: ["kulo_android"],
    handler: inv => dispatch({ ...inv, envId: "local" }),
  });
  registerCleanup(() => mcp.close());
  return { mcp, send, phone, phones, ticket, member, effects, loseNext: () => { drop = true; }, last: () => send.mock.calls.at(-1)?.[1] };
}

it("revokes device calls from an existing worker session when its member is disabled", async () => {
  const f = await open("task"), c = client(f.mcp);
  await c.init();
  expect((await c.call(1, screen)).ok).toBe(true);
  f.member.enabled = false;
  expect((await c.call(2, tap)).ok).toBe(false);
  expect(f.send).toHaveBeenCalledTimes(1);
  expect(f.effects.size).toBe(0);
});

for (const kind of ["main", "task"] as const) describe("kulo_android " + kind, () => {
  it("advertises only current phone actions and keeps retired calls off the device", async () => {
    const f = await open(kind), c = client(f.mcp);
    await c.init();
    const actions = await c.actions();
    expect(actions).toEqual(["list_devices", ...ANDROID_ACTIONS]);
    for (const [i, action] of ["audio_status", "audio_stop", "notify", "apps", "file_export", "tap_xy"].entries()) {
      expect(actions).not.toContain(action);
      const denied = await c.call(i + 2, { action, device_id: "p1" });
      expect(denied.ok).toBe(false);
      expect(denied.text).toContain("list_devices");
    }
    expect(f.send).not.toHaveBeenCalled();
    expect((await c.call(9, screen)).ok).toBe(true);
    expect(f.send).toHaveBeenCalledOnce();
  });

  it("isolates interleaved MCP sessions and never resends a write after a lost reply", async () => {
    const f = await open(kind), a = client(f.mcp), b = client(f.mcp);
    expect.soft((await a.init()).sessionIssued).toBe(true);
    expect((await a.call(2)).ok).toBe(true);
    const first = f.last();
    expect((await a.call(2)).ok).toBe(true);
    expect(f.last()).toEqual(first);
    await b.init();
    await a.call(2);
    expect.soft(f.last()).toEqual(first);
    const count = f.effects.size;
    expect((await b.call(3)).ok).toBe(true);
    expect((await a.call(3)).ok).toBe(true);
    expect.soft(f.effects.size - count).toBe(2);
    expect((await b.call(4, screen)).ok).toBe(true);
    expect.soft((await a.call(4, { ...screen, marks: true })).ok).toBe(true);
    await a.call(5);
    const before = f.last();
    await b.close();
    await a.call(5);
    expect.soft(f.last()).toEqual(before);
    expect.soft((await b.call(6)).status).toBe(404);
    const starts = f.send.mock.calls.length, applied = f.effects.size;
    f.loseNext();
    expect((await a.call(11)).ok).toBe(false);
    expect((await a.call(11)).ok).toBe(false);
    await b.init();
    expect.soft((await a.call(11)).ok).toBe(false);
    await b.close();
    expect.soft((await a.call(11)).ok).toBe(false);
    await a.close();
    await a.init();
    expect.soft((await a.call(11, { ...tap, ref: "s1:3" })).ok).toBe(false);
    expect.soft((await a.call(12, { action: "tap", args_json: '{"id":2,"screen":"s1"}' })).ok).toBe(false);
    expect.soft(f.send.mock.calls.length - starts).toBe(1);
    expect.soft(f.effects.size - applied).toBe(1);
    expect((await a.call(13, screen)).ok).toBe(true);
    expect((await a.call(14, { ...tap, ref: "s2:5" })).ok).toBe(true);
    f.phones.push({ ...f.phone, id: "p2" });
    f.ticket.androidDeviceIds = ["p1", "p2"];
    expect((await a.call(11, { ...tap, device_id: "p2" })).ok).toBe(true);
  });

  it("supports one legacy client and refuses ambiguous calls without a session header", async () => {
    const f = await open(kind), a = client(f.mcp, false), b = client(f.mcp, false);
    await a.init();
    expect((await a.call(7)).ok).toBe(true);
    await a.call(7);
    expect(f.effects.size).toBe(1);
    await a.close();
    expect.soft((await a.call(9)).ok).toBe(false);
    await a.init();
    expect((await a.call(7)).ok).toBe(true);
    expect(f.effects.size).toBe(2);
    await b.init();
    for (const c of [a, b]) expect((await c.call(8)).text).toContain("Mcp-Session-Id");
    expect(f.effects.size).toBe(2);
  });

  it("fences a second client while the first write has no receipt, then permits an independent confirmed action", async () => {
    const f = await open(kind), a = client(f.mcp), b = client(f.mcp);
    await a.init();
    let accept!: () => void, sent!: () => void;
    const gate = new Promise<void>(resolve => { accept = resolve; });
    const started = new Promise<void>(resolve => { sent = resolve; });
    f.send.mockImplementationOnce(async (_id, req) => { sent(); await gate; return receipt(req); });
    const pending = a.call(8);
    await started;
    try {
      await b.init();
      expect.soft((await b.call(8)).ok).toBe(false);
      expect.soft((await b.call(9)).ok).toBe(false);
      expect.soft(f.send).toHaveBeenCalledOnce();
    } finally { accept(); }
    expect((await pending).ok).toBe(true);
    expect((await b.call(8)).ok).toBe(true);
    expect(f.last()?.operationId).not.toBe(f.send.mock.calls[0]![1].operationId);
  });

  it("permits retry before screenshot staging, honors pause, disabled and offline states including named targets", async () => {
    const f = await open(kind), c = client(f.mcp);
    await c.init();
    const take = () => c.call(5, { action: "screen", stage_for_user: true });
    f.loseNext();
    expect((await take()).ok).toBe(false);
    const first = f.last();
    expect.soft((await take()).ok).toBe(true);
    expect(f.last()).toEqual(first);
    expect.soft(f.send.mock.calls).toHaveLength(2);
    const virtual = (operation: "status" | "stop") => ({ action: "virtual_screen", device_id: "p1", args_json: JSON.stringify({ operation }) });
    for (const paused of [true, false]) {
      f.phone.android = { ...f.phone.android, enabled: paused, paused };
      const before = f.send.mock.calls.length;
      expect.soft((await c.call(5, { action: "screen", stage_for_user: true })).ok).toBe(false);
      expect.soft((await c.call(6, screen)).ok).toBe(false);
      expect.soft((await c.call(7, { ...screen, device_id: "p1" })).ok).toBe(false);
      expect.soft(f.send.mock.calls.length).toBe(before);
      expect((await c.call(paused ? 10 : 11, virtual("status"))).ok).toBe(true);
      expect((await c.call(paused ? 12 : 13, virtual("stop"))).ok).toBe(true);
    }
    f.phone.online = false;
    expect((await c.call(14, virtual("status"))).ok).toBe(false);
  });
});

it("does not repeat an uncertain screenshot staging operation", async () => {
  const execute = vi.fn(async (_device: string, req: AndroidRequest) => receipt(req));
  const resolveAssets = vi.fn(async () => { throw new Error("interrupted while staging"); });
  const kernel = createCapabilityKernel({ android: { hubId: () => "h", execute, resolveAssets } });
  const call = (callId: string) => kernel.android({ conversationId: 1, callId, androidCalls, androidDeviceIds: ["p1"] }, { ...screen, stage_for_user: true });
  const androidCalls = new Map();
  await expect(call("a")).rejects.toThrow("interrupted");
  for (const callId of ["a", "b"]) await expect(call(callId)).rejects.toMatchObject({ code: "android_outcome_unknown" });
  expect(resolveAssets).toHaveBeenCalledOnce();
});
