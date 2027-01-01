import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import {
  EXTERNAL_AGENT_STRUCTURED_DISPATCH_CAPABILITY as structured, EXTERNAL_AGENT_WEB_FETCH_ONLY_CAPABILITY as fetchOnly,
  type ExternalAgentKind, type ExternalClientConnection, type TicketRecord,
} from "@kulo/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isExternalAgentRequest } from "../packages/env/src/external-agent-validation.js";
import { startExternalAgentMcp, startMainBrainMcp } from "../packages/env/src/loopback-mcp-server.js";
import { externalWorkerHints } from "../packages/hub/src/execution-capabilities.js";
import { mainBrainToolSurface } from "../packages/hub/src/main-brain-acp-helpers.js";
import { createMainBrainMcpDispatcher, type MainBrainAuthorizedTurn } from "../packages/hub/src/main-brain-wiring.js";
import { buildExternalAgentRunRequest } from "../packages/hub/src/prompts/external-agent.js";
import { buildMainBrainStaticPrompt } from "../packages/hub/src/prompts/main-brain-acp.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { createHubFixture, seedKuloTicket } from "./helpers/hub-harness.js";
import { callMcpJsonRpc } from "./helpers/acp-harness.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";

afterEach(() => vi.restoreAllMocks());

const peer = "test-peer";
const scope = { envId: peer, taskId: "T-9", runEpoch: 1, runId: "run-web" };
async function setup() {
  const { hub } = await createHubFixture();
  const device = makeEnvDescriptor({ id: peer, kind: "reverse-ws", capabilities: ["external-agents", structured, fetchOnly] });
  vi.spyOn(hub.envManager, "getEnvDescriptor").mockImplementation(id => id === peer ? device : undefined);
  vi.spyOn(hub.envManager, "listEnvs").mockReturnValue([device]);
  const clients: Record<string, ExternalClientConnection> = {};
  vi.spyOn(hub._rt.settingsStore, "getExternalClients").mockImplementation(() => clients);
  const cap = hub._rt.capAssembly!;
  const client = (kind: ExternalAgentKind): ExternalClientConnection =>
    clients[kind] ??= { id: kind, envId: peer, kind, updatedAt: 1, models: [], verifiedAt: 1 };
  const main = (kind: ExternalAgentKind, scoped = false) =>
    mainBrainToolSurface(cap.resolveMainBrainMcpTools, client(kind), "isolated_brain", device.capabilities, scoped, false);
  const worker = async (kind: ExternalAgentKind, overrides: Partial<TicketRecord> = {}) => {
    await seedKuloTicket(hub, peer, scope.taskId, {
      status: "running", readOnly: true, workspaceDir: "/tmp/workspace", executionDomain: "computer",
      externalExecution: { binding: { kind, envId: peer }, runId: scope.runId, workspaceMode: "read_only" }, ...overrides,
    });
    return (await hub.harness.snapshot(KuloStateDoc, BG))!.tickets[scope.taskId]!;
  };
  const request = (ticket: Readonly<TicketRecord>, envCapabilities = device.capabilities, resumed = false) => buildExternalAgentRunRequest({
    ticket, runEpoch: scope.runEpoch, runId: scope.runId, isResumingNativeSession: resumed, followUpText: "check",
    materialized: [], hasConnections: false, memoryEnabled: false, envCapabilities,
    enabledMcpTools: cap.resolveExternalWorkerMcpTools(ticket), ...cap.getCapabilityFlags(ticket),
  });
  return { hub, cap, device, client, main, worker, request };
}

describe("Native tools and per-operation Kulo grants", () => {
  it.each(["main", "worker"] as const)("restricts the %s ACP call guide, tools/list and actual loopback execution to fetch", async role => {
    const handler = vi.fn(async () => ({ ok: true }));
    const base = { ...scope, cwd: useTempDir(), enabledTools: ["kulo_web"], kuloWebFetchOnly: true, handler };
    const mcp = role === "main" ? await startMainBrainMcp({ ...base, conversationId: 1, turnToken: "fixture" })
      : await startExternalAgentMcp({ ...base, allowSubagents: false, readOnly: true });
    registerCleanup(() => mcp.close());
    const rpc = async (id: number, method: string, params?: unknown) =>
      (await callMcpJsonRpc(mcp.server.url, mcp.server.headers[0]!.value, { jsonrpc: "2.0", id, method, params })).body;
    expect(mcp.callGuide()).toContain("fetch(url)");
    expect(mcp.callGuide()).not.toMatch(/search|query|max_results/);
    const list = await rpc(1, "tools/list");
    expect(list.result).toMatchObject({ tools: [{ name: "kulo_web", inputSchema: { properties: { action: { enum: ["fetch"] } } } }] });
    expect(JSON.stringify(list.result)).not.toMatch(/search\(query\)|"query"|max_results/);
    const call = (id: number, args: Record<string, string>) => rpc(id, "tools/call", { name: "kulo_web", arguments: args });
    const denied = await call(2, { action: "search", query: "example" });
    expect(handler).not.toHaveBeenCalled();
    expect(JSON.stringify(denied)).not.toMatch(/search\(query\)|max_results/);
    await call(3, { action: "fetch", url: "https://example.test/" });
    expect(handler).toHaveBeenCalledOnce();
  });

  it("keeps isolated chat restrictions and disables duplicate search only on a supported node", async () => {
    const { device, main, client } = await setup();
    for (const kind of ["codex", "claude-code", "pi"] as const) {
      const tools = main(kind, true);
      expect(tools.enabledMcpTools).toContain("kulo_web");
      expect(tools.kuloWebFetchOnly).toBeUndefined();
      const text = buildMainBrainStaticPrompt({ kind, scoped: true, ...tools, language: "en" });
      expect(text).toContain("no local files/terminal");
      expect(text).not.toMatch(/native web search|kulo_browser|kulo_desktop/);
    }
    const tools = main("antigravity");
    expect(tools.enabledMcpTools).toContain("kulo_web");
    expect(tools.kuloWebFetchOnly).toBe(true);
    const text = buildMainBrainStaticPrompt({ kind: "antigravity", ...tools, language: "en" });
    expect(text).toContain("native web search (search_web)");
    expect(text).toContain("kulo_web (fetch only)");
    expect(main("antigravity", true).enabledMcpTools).not.toContain("kulo_web");
    device.capabilities = [structured];
    expect(main("antigravity").enabledMcpTools).not.toContain("kulo_web");
    client("antigravity").capabilityHints = { nativeWebSearch: false };
    expect(main("antigravity").enabledMcpTools).toContain("kulo_web");
    client("antigravity").capabilityHints = { httpMcp: false, nativeWebSearch: true };
    expect(main("antigravity").enabledMcpTools).toEqual([]);
    expect(buildMainBrainStaticPrompt({ kind: "antigravity", nativeWebSearch: false, enabledMcpTools: [] }))
      .not.toContain("search_web");
  });

  it("keeps a client-specific image opt-out separate from other accounts on the same device", () => {
    const binding = { kind: "codex" as const, envId: peer };
    const saved = { ...binding, id: "first", updatedAt: 1, models: [], verifiedAt: 1, capabilityHints: { imageInput: true } };
    const clients = { first: saved, second: { ...saved, id: "second", capabilityHints: { imageInput: false } },
      another: { ...saved, id: "another", agentRef: "other" } };
    expect(externalWorkerHints(binding, clients, "first")?.imageInput).toBe(true);
    expect(externalWorkerHints(binding, clients, "second")?.imageInput).toBe(false);
    expect(externalWorkerHints(binding, clients, "another")?.imageInput).toBe(false);
  });

  it("matches the worker client, native tools, node version and mode, including lightweight and resumed work", async () => {
    const { worker, client, request, device } = await setup();
    for (const kind of ["antigravity", "codex", "claude-code", "pi"] as const) {
      const ticket = await worker(kind);
      const req = request(ticket);
      expect(isExternalAgentRequest(req)).toBe(true);
      expect(req.enabledMcpTools?.includes("kulo_web")).toBe(kind !== "claude-code");
      expect(req.kuloWebFetchOnly).toBe(kind === "antigravity" || kind === "codex" ? true : undefined);
      expect(req.developerInstructions).toContain("native read");
      expect(req.developerInstructions).toContain("Never bypass a denial");
      if (req.kuloWebFetchOnly) {
        expect(req.developerInstructions).toContain("fetch only");
        expect(request(ticket, device.capabilities, true).kuloWebFetchOnly).toBe(true);
        const older = request(ticket, [structured]);
        expect(older.kuloWebFetchOnly).toBeUndefined();
        expect(older.enabledMcpTools).not.toContain("kulo_web");
      }
    }
    const light = await worker("codex", { workspaceDir: "/tmp/table/T-9" });
    expect(request(light)).toMatchObject({ taskTools: false, kuloWebFetchOnly: true });
    client("codex").capabilityHints = { nativeWebSearch: false };
    expect(request(light).kuloWebFetchOnly).toBeUndefined();
    expect(request(light).enabledMcpTools).toContain("kulo_web");
    device.online = false;
    expect(request(await worker("antigravity")).enabledMcpTools).not.toContain("kulo_web");
    device.online = true;
    client("codex").capabilityHints = { httpMcp: false, nativeWebSearch: true };
    expect(request(light).enabledMcpTools).toEqual([]);
    expect(request(light).kuloWebFetchOnly).toBeUndefined();
  });

  it("rejects search at the Hub even if a client bypasses its schema and rechecks the running worker", async () => {
    const { hub, cap, worker, main } = await setup();
    const search = vi.spyOn(hub.search, "search").mockRejectedValue(new Error("Unexpected search"));
    const get = vi.spyOn(hub.search, "fetch").mockResolvedValue({ url: "https://example.test/" } as never);
    const turn: MainBrainAuthorizedTurn = {
      conversationId: 1, topicId: "root", inputEntryIds: [1], envId: peer, markPrivateHealth: () => {},
      enabledTools: main("antigravity").enabledMcpTools, kuloWebFetchOnly: true,
    };
    const dispatch = createMainBrainMcpDispatcher({
      authorizeToolCall: () => turn, capabilities: cap.mainBrainCapabilities, redact: (s: string) => s,
    } as never);
    const call = (args: Record<string, string>) => dispatch({
      scopeKind: "main", conversationId: 1, envId: peer, turnToken: "fixture", name: "kulo_web", args,
    } as never);
    const query = { action: "search", query: "test" }, page = { action: "fetch", url: "https://example.test/" };
    await expect(call(query)).rejects.toMatchObject({ code: "workspace_scope_denied" });
    await call(page);
    await worker("codex");
    const web = cap.externalWorkerCapabilities.web!;
    await expect(web(scope, query)).rejects.toThrow(/fetch/);
    await expect(web({ ...scope, runEpoch: 2 }, page)).rejects.toThrow();
    await web(scope, page);
    expect(search).not.toHaveBeenCalled();
    expect(get).toHaveBeenCalledTimes(2);
  });
});
