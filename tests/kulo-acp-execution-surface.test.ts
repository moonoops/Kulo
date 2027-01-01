import { join } from "node:path";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMainBrainMcpDispatcher, type MainBrainAuthorizedTurn } from "../packages/hub/src/main-brain-wiring.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { createHubFixture, seedKuloTicket } from "./helpers/hub-harness.js";
import { useTempDir, writeFile } from "./helpers/temp-env.js";

afterEach(() => vi.restoreAllMocks());

const peer = "peer-a";
const scope = { envId: peer, taskId: "T-ACP", runId: "test-run", runEpoch: 2 };
async function setup(mode: "sandboxed" | "trusted" = "sandboxed") {
  const { hub } = await createHubFixture();
  const device = makeEnvDescriptor({ id: peer, kind: "reverse-ws", capabilities: ["agent-browser", "agent-desktop", "trusted-host-v1"] });
  const other = makeEnvDescriptor({ capabilities: ["agent-browser", "agent-desktop"] });
  vi.spyOn(hub.envManager, "getEnvDescriptor").mockImplementation(id => [device, other].find(d => d.id === id));
  vi.spyOn(hub.envManager, "listEnvs").mockImplementation(() => [device, other]);
  vi.spyOn(hub._rt.settingsStore, "getExecutionTrustMode").mockReturnValue("trusted");
  const use = vi.spyOn(hub.envManager, "requestComputerUse").mockImplementation(async (_, req) =>
    ({ tool: req.tool, action: req.action, platform: device.platform, ok: true }));
  await seedKuloTicket(hub, peer, scope.taskId, {
    status: "running", runEpoch: scope.runEpoch, executionVersion: "member-v1", executionDomain: "computer",
    memberExecution: { version: 1, mode: "self", scope: "private", authorId: "member", memberId: "member", sourceEntryId: 17, grantKey: "fixture" },
    externalExecution: { binding: { kind: "cursor", envId: peer }, runId: scope.runId, workspaceMode: "direct", children: {} },
  });
  await hub.harness.commit(async tx => {
    const st = await tx.doc(KuloStateDoc);
    st.ticketExecutionModes = { ...st.ticketExecutionModes, [scope.taskId]: { runEpoch: scope.runEpoch, mode } };
  }, BG);
  const ticket = (await hub.harness.snapshot(KuloStateDoc, BG))!.tickets[scope.taskId]!;
  const cap = hub._rt.capAssembly!;
  const worker = cap.externalWorkerCapabilities;
  const turn: MainBrainAuthorizedTurn = {
    conversationId: 1, topicId: "root", inputEntryIds: [11], envId: peer, markPrivateHealth: () => {},
  };
  const dispatch = createMainBrainMcpDispatcher({
    authorizeToolCall: () => turn, capabilities: cap.mainBrainCapabilities, redact: (s: string) => s,
  } as never);
  const mainSkill = (args: Record<string, unknown>) => dispatch({
    scopeKind: "main", conversationId: 1, envId: peer, turnToken: "fixture", name: "kulo_skill", args,
  } as never);
  return { hub, device, other, cap, worker, use, ticket, turn, mainSkill };
}

describe("ACP device and skill grants", () => {
  it("advertises computer tools whenever any online computer has the capability and keeps same-name surfaces pinned", async () => {
    const { hub, cap, device, other, use, turn } = await setup();
    const tools = () => cap.resolveMainBrainMcpTools({ envId: peer, kind: "cursor", posture: "isolated_brain" });
    device.capabilities = ["agent-browser"];
    other.capabilities = ["agent-browser"];
    expect(tools()).toContain("kulo_browser");
    expect(tools()).not.toContain("kulo_desktop");
    other.capabilities = ["agent-browser", "agent-desktop"];
    expect(tools()).toContain("kulo_desktop");
    await cap.mainBrainCapabilities.browser!(turn, { action: "open", url: "https://example.test/", device: peer });
    await cap.mainBrainCapabilities.browser!(turn, { action: "snapshot" });
    device.online = false;
    other.online = false;
    expect(tools()).not.toContain("kulo_browser");
    device.online = true;
    await hub.close();
    expect(use.mock.calls.map(([id, req]) => [id, req.action])).toEqual([[peer, "open"], [peer, "snapshot"], [peer, "close"]]);
  });

  it("cleans up a member's desktop session on the bound device when the ticket ends", async () => {
    const { hub, worker, use } = await setup();
    await worker.desktop!(scope, { action: "snapshot", app: "Sample" });
    await Promise.all(hub._rt.computer.onTicketEnded(scope.taskId));
    expect(use.mock.calls).toHaveLength(2);
    const req = use.mock.calls[0]![1];
    expect(use.mock.calls[1]?.slice(0, 2)).toEqual([peer, { tool: "desktop", action: "close", sessionId: "sessionId" in req && req.sessionId }]);
  });

  it("matches the selected peer, live switches and actual skill eligibility", async () => {
    const { hub, cap, ticket, worker, device } = await setup();
    const tools = () => cap.resolveExternalWorkerMcpTools(ticket);
    const skill = (id: string) => worker.skill!(scope, { action: "read", id });
    expect(tools()).toEqual(expect.arrayContaining(["kulo_browser", "kulo_desktop", "kulo_skill", "kulo_web"]));
    expect(await skill("desktop-automation")).toMatchObject({ content: expect.stringContaining("kulo_desktop") });
    expect(await skill("browser-automation")).toMatchObject({ content: expect.stringContaining("kulo_browser") });
    device.capabilities = ["agent-desktop"];
    expect(tools()).not.toContain("kulo_browser");
    expect(tools()).toContain("kulo_desktop");
    await expect(skill("browser-automation")).rejects.toMatchObject({ code: "skill_context_denied" });
    hub._rt.computer.setInitialSettings({ browserEnabled: true, desktopEnabled: false });
    expect(tools()).not.toContain("kulo_desktop");
    await expect(skill("desktop-automation")).rejects.toMatchObject({ code: "skill_context_denied" });
    device.online = false;
    device.capabilities = ["agent-browser", "agent-desktop"];
    expect(cap.getCapabilityFlags(ticket).browserPoolEnabled).toBe(false);
    expect(cap.getCapabilityFlags({ ...ticket, envId: "missing" }).browserPoolEnabled).toBe(false);
  });

  it("enforces the frozen sandbox on worker computer and web calls", async () => {
    const { hub, worker, use } = await setup();
    const fetch = vi.spyOn(hub.search, "fetch").mockResolvedValue({ url: "https://example.test/" } as never);
    await worker.desktop!(scope, { action: "snapshot", app: "Sample" });
    expect(use.mock.calls[0]![0]).toBe(peer);
    expect(use.mock.calls[0]![1]).toMatchObject({ tool: "desktop", executionMode: "sandboxed" });
    await worker.browser!(scope, { action: "snapshot" });
    expect(use.mock.calls[1]![0]).toBe(peer);
    expect(use.mock.calls[1]![1]).toMatchObject({ tool: "browser", executionMode: "sandboxed" });
    await expect(worker.web!(scope, { action: "fetch", url: "http://127.0.0.1/" })).rejects.toThrow();
    await expect(worker.desktop!({ ...scope, runEpoch: 1 }, { action: "status" })).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
    expect(use).toHaveBeenCalledTimes(2);
  });

  it("isolates and closes a member's task browser even on a trusted host", async () => {
    const { hub, worker, use } = await setup("trusted");
    await worker.browser!(scope, { action: "open", url: "https://example.test/" });
    await worker.browser!(scope, { action: "snapshot" });
    const first = use.mock.calls[0]![1];
    if (first.action !== "open") throw new Error("Expected a browser open request");
    const sessionId = first.sessionId;
    expect(sessionId).toMatch(/^kulo-[0-9a-f]{28}$/);
    for (const [envId, req] of use.mock.calls) {
      expect(envId).toBe(peer);
      expect(req).toMatchObject({ tool: "browser", sessionId, executionMode: "sandboxed" });
    }
    await expect(worker.browser!(scope, { action: "eval", code: "1+1" })).rejects.toMatchObject({ code: "invalid_arguments" });
    await Promise.all(hub._rt.computer.onTicketEnded(scope.taskId));
    expect(use.mock.calls.map(([id, req]) => [id, req.action, "sessionId" in req && req.sessionId])).toEqual([
      [peer, "open", sessionId], [peer, "snapshot", sessionId], [peer, "close", sessionId],
    ]);
  });

  it("uses the same runtime catalog for worker bundle projection and MCP bundle listing", async () => {
    const { hub, worker, ticket, cap } = await setup();
    const source = useTempDir("kulo-skill-chat-");
    writeFile(join(source, "SKILL.md"), "---\nname: chat-only\ndescription: Chat only\n---\nBody\n");
    await hub.skills.manage({ action: "import", source, audiences: ["chat"], commandId: "import-chat-only" });
    const bundles = await hub.skills.listProjectableSkillBundles();
    const chat = bundles.find(b => b.name === "chat-only")!;
    const html = bundles.find(b => b.id === "interactive-html")!;
    const projected = () => cap.getSkillBundlePathsForAgent("cursor", ticket);
    const listed = async () => (await worker.skill!(scope, { action: "list_bundles" }) as { bundles: typeof bundles }).bundles;
    expect(await projected()).not.toContain(chat.sourceDir);
    expect(await listed()).not.toContainEqual(chat);
    expect(await projected()).toContain(html.sourceDir);
    expect(await listed()).toContainEqual(html);
  });

  it("filters an ordinary chat's skill catalog, hides local metadata and denies management and bundles", async () => {
    const { turn, mainSkill } = await setup();
    turn.topicId = "direct";
    turn.enabledTools = turn.scopedTools = ["kulo_skill", "kulo_web"];
    const list = await mainSkill({ action: "list" }) as { skills: Array<{ id: string }> };
    const ids = list.skills.map(s => s.id);
    expect(ids).toContain("interactive-html");
    expect(ids).not.toContain("browser-automation");
    expect(ids).not.toContain("desktop-automation");
    expect(JSON.stringify(list)).not.toMatch(/sourceUrl|diagnostics|syncedAgents|sourceDir|audiences/);
    const inspect = await mainSkill({ action: "inspect", id: "interactive-html" });
    expect(inspect).toMatchObject({ skill: { id: "interactive-html" } });
    expect(JSON.stringify(inspect)).not.toMatch(/sourceUrl|diagnostics|syncedAgents|sourceDir|audiences/);
    expect(await mainSkill({ action: "read", id: "interactive-html" })).toMatchObject({ content: expect.any(String) });
    await expect(mainSkill({ action: "read", id: "browser-automation" })).rejects.toMatchObject({ code: "skill_context_denied" });
    for (const action of ["enable", "disable", "import", "update", "remove", "rollback", "list_bundles", "materialize"]) {
      await expect(mainSkill({ action, id: "interactive-html" })).rejects.toMatchObject({ code: "workspace_scope_denied" });
    }
  });

  it("honors an explicit main-turn tool set and preserves older unscoped callers", async () => {
    const { turn, mainSkill } = await setup();
    const read = { action: "read", id: "browser-automation" };
    turn.enabledTools = [];
    await expect(mainSkill(read)).rejects.toMatchObject({ code: "workspace_scope_denied" });
    turn.enabledTools = ["kulo_skill"];
    await expect(mainSkill(read)).rejects.toMatchObject({ code: "skill_context_denied" });
    delete turn.enabledTools;
    expect(await mainSkill(read)).toMatchObject({ content: expect.stringContaining("kulo_browser") });
  });
});
