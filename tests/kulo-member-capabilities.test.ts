import { join } from "node:path";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveManagedBrowserExecutable } from "../packages/env/src/computer-browser-host.js";
import { ComputerUseService } from "../packages/env/src/computer-use.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { assignmentWorker } from "./helpers/assignment-worker.js";
import {
  allToolResults, allToolResultsText, collectContextTools, createHubFixture, extractSkillCatalog,
  reportTurn, sendAndWait, toolResultText, toolTurn, waitForTicketStatus, type HubFixtureOptions,
} from "./helpers/hub-harness.js";
import { createMockHttpServer, startEnvAgent } from "./helpers/net-ws-harness.js";
import { waitFor } from "./helpers/temp-env.js";

afterEach(() => vi.restoreAllMocks());

const device = "test-laptop";
const browser = "kulo_browser", desktop = "kulo_desktop";
const discover = () => toolTurn("tool_search", { query: [browser, desktop].join(" "), limit: 3 });
const open = () => toolTurn(browser, { action: "open", url: "https://example.test/" });
const snapshot = () => toolTurn(desktop, { action: "snapshot", app: "Test App" });

// Real Hub and paired Env on loopback. No user profile, external model or personal desktop.
async function fixture(worker: HubFixtureOptions["worker"], options: { browser?: boolean; desktop?: boolean; realBrowser?: boolean } = {}) {
  const fx = await createHubFixture({
    enableLocalEnv: true, http: true, worker,
    config: { roles: {}, externalClients: {}, envTokens: { [device]: "fixture" }, workerEnvIds: [device] },
  });
  const { hub, scripted } = fx;
  const rootDir = join(fx.dir, "laptop");
  let clicked = false;
  const computer = new ComputerUseService({
    rootDir, browserEnabled: options.browser ?? true, desktopEnabled: options.desktop ?? true,
    // Keep desktop session handling and ref validation real. Only emulate the native app.
    runner: options.realBrowser ? undefined : async ({ tool, args }) => {
      if (tool !== "agent-desktop") throw new Error("Unexpected driver");
      if (args.includes("click") && args.includes("@stest:e1")) clicked = true;
      return { ok: true, data: { app: "Test App", snapshot_id: "stest", complete: true,
        tree: { role: "window", children: [{ role: "button", ref_id: "@stest:e1", name: clicked ? "Confirmed" : "Start" }] } } };
    },
  });
  const dispatch = computer.request.bind(computer);
  const request = vi.spyOn(computer, "request");
  if (!options.realBrowser) request.mockImplementation(async (r, ...rest) => r.tool === "desktop" ? dispatch(r, ...rest) : ({
    tool: r.tool, action: r.action, platform: "darwin", ok: true,
    ...("sessionId" in r ? { sessionId: r.sessionId } : {}),
    data: { snapshot: "@e1" },
  }));
  await startEnvAgent({
    rootDir, envId: device, name: "Test Laptop", authToken: "fixture", hubUrl: fx.server!.envWsUrl,
    reconnect: false, computerUseService: computer,
  });
  await waitFor(() => hub.envManager.getEnvDescriptor(device)?.online);
  let memberId: string | undefined;
  const calls = () => scripted!.calls.filter(c => c.role === "worker" && (!memberId || !collectContextTools(c.ctx).has("kulo_work"))).map(c => c.ctx);
  const tickets = async () => Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets);
  const addMember = () => hub.collaboration.saveAgent({
    name: "Analyst", instructions: "资料整理", memory: "",
    assistant: { defaultProvider: "openai", defaultModel: "test-model", thinkingLevel: "off" },
  });
  const run = async ({ delegateTo, tryTransfer, ...changes }: Record<string, unknown> & { delegateTo?: string; tryTransfer?: boolean } = {},
    text = "请测试这台电脑的桌面与浏览器交互", topicId = "root", targetDeviceId?: string) => {
    memberId = delegateTo;
    const goal = "核实两种工具的操作结果";
    const coordinate = assignmentWorker(() => delegateTo!, goal, "已核对");
    let childStep = 0, transferAttempted = false;
    scripted!.setHandlers({ worker: !delegateTo ? worker : (ctx, call) => {
      if (collectContextTools(ctx).has("kulo_work")) {
        if (tryTransfer && !transferAttempted) {
          transferAttempted = true;
          return toolTurn("kulo_work", { action: "delegate", member_id: delegateTo, goal, inherit_browser_session: true });
        }
        return coordinate(ctx, call);
      }
      const step = Array.isArray(worker) ? worker[childStep++] : worker;
      if (!step) throw new Error("Unscripted member call");
      return typeof step === "function" ? step(ctx, call) : step;
    }, orchestrator: [
      toolTurn("kulo_dispatch", {
        command_id: "computer", title: "桌面与浏览器交互实测", goal,
        scope: "仅在测试页面和测试窗口操作", task_kind: "debugging", env_id: device, inline_wait_ms: 0, ...changes,
      }), "已安排", "收到结果",
    ] });
    await sendAndWait(hub, text, { topicId, targetDeviceId });
    return waitFor(async () => {
      const all = await tickets();
      if (delegateTo && !all.some(t => t.executionRoute?.kind === "own" && t.finalRelay?.state === "submitted" && !t.cleanupPending))
        return false;
      const t = all.find(t => !delegateTo || t.memberExecution?.memberId === delegateTo);
      return t && !["queued", "running", "pausing"].includes(t.status) && !t.cleanupPending && t;
    }, { timeoutMs: options.realBrowser ? 24_000 : 8_000, diagnose: async () => ({
      status: (await tickets()).map(t => [t.status, t.waiting?.reason, t.envId, t.latestReport?.summary]),
      dispatch: scripted!.calls.map(c => allToolResultsText(c.ctx, "kulo_dispatch")).join("").slice(-400),
      assignment: scripted!.calls.map(c => allToolResultsText(c.ctx, "kulo_work")).join("").slice(-400),
    }) });
  };
  const chats = () => scripted!.calls.filter(c => c.role === "orchestrator").map(c => c.ctx);
  return { hub, calls, chats, run, request, addMember, scripted: scripted! };
}

describe("built-in computer tasks", () => {
  it("limits foreground discovery, skills and web requests to a direct member's own scope", async () => {
    const f = await fixture("unused");
    const member = await f.addMember();
    vi.spyOn(f.hub._rt.settingsStore, "getExecutionTrustMode").mockReturnValue("trusted");
    const fetch = vi.spyOn(f.hub.search, "fetch").mockResolvedValue({ url: "http://127.0.0.1/", title: "private",
      content: "private", sources: [], truncated: false });
    f.scripted.setHandlers({ orchestrator: [
      toolTurn("tool_search", { query: "kulo_settings_update kulo_browser kulo_desktop kulo_memory_recall kulo_host_action" }),
      toolTurn("kulo_skill_read", { id: "desktop-automation" }),
      toolTurn("web_fetch", { url: "http://127.0.0.1/" }), "已检查",
    ] });
    await sendAndWait(f.hub, "核对当前可用工具", { topicId: member.topicId, targetDeviceId: "local" });
    const ctx = f.chats().at(-1)!;
    expect(allToolResults(ctx, "tool_search")[0]?.isError).toBeFalsy();
    for (const name of [browser, desktop, "kulo_settings_update", "kulo_memory_recall", "kulo_host_action"]) {
      expect(collectContextTools(ctx).has(name)).toBe(false);
    }
    expect(extractSkillCatalog(ctx)).not.toContain("desktop-automation");
    expect(allToolResults(ctx, "kulo_skill_read")[0]?.isError).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
    expect(allToolResults(ctx, "web_fetch")[0]?.isError).toBe(true);
    expect(f.request).not.toHaveBeenCalled();
  });

  it.each(["kulo", "direct", "delegated"])("discovers and uses both tools on the assigned peer without a project (%s)", async route => {
    const f = await fixture([
      toolTurn("kulo_skill_read", { id: "browser-automation" }),
      toolTurn("kulo_skill_read", { id: "desktop-automation" }),
      discover(), open(), toolTurn(browser, { action: "click", ref: "@e1" }),
      snapshot(), toolTurn(desktop, { action: "click", app: "Test App", ref: "@stest:e1" }), snapshot(),
      reportTurn("两项交互均已核对"),
    ]);
    const member = route === "kulo" ? undefined : await f.addMember();
    const t = route === "direct" ? await f.run({}, undefined, member!.topicId) :
      route === "delegated" ? await f.run({ delegateTo: member!.id }, "请让 Analyst 检查桌面和浏览器交互。") : await f.run();
    expect(t).toMatchObject({ envId: device, agentAssignment: { taskKind: "debugging" },
      memberExecution: { mode: route === "delegated" ? "delegated" : "self", memberId: member?.id ?? "kulo",
        authorId: route === "direct" ? member!.id : "kulo", scope: "private", sourceEntryId: expect.any(Number) } });
    expect(t.externalExecution).toBeUndefined();
    expect(t.executionRoute?.kind).toBe(route === "delegated" ? "assignment" : "own");
    expect(t.projectId).toBeUndefined();
    const [first, second] = f.calls();
    expect([...collectContextTools(first!)]).toEqual(expect.arrayContaining(["tool_search", "kulo_skill_read", "web_fetch"]));
    for (const name of [browser, desktop, "kulo_skill_materialize", "kulo_dispatch", "bash", "kulo_memory_recall", "kulo_host_action"]) {
      expect(collectContextTools(first!).has(name)).toBe(false);
    }
    if (route === "direct") {
      const chat = collectContextTools(f.chats()[0]!);
      expect([...chat]).toEqual(expect.arrayContaining(["kulo_dispatch", "tool_search", "kulo_skill_read", "web_fetch"]));
      for (const name of [browser, desktop, "kulo_settings_update", "kulo_memory_recall"]) expect(chat.has(name)).toBe(false);
    }
    expect(extractSkillCatalog(first!)).toContain("desktop-automation");
    expect(extractSkillCatalog(first!)).toContain("browser-automation");
    expect(collectContextTools(second!).has("kulo_skill_materialize")).toBe(true);
    const last = f.calls().at(-1)!;
    expect([...collectContextTools(last)]).toEqual(expect.arrayContaining([browser, desktop]));
    expect(allToolResults(last).filter(r => r.isError)).toEqual([]);
    expect(allToolResultsText(last, browser)).toContain(device);
    expect(allToolResultsText(last, desktop)).toContain(device);
    const windows = allToolResults(last, desktop).map(toolResultText);
    expect(windows[0]).toContain("Start");
    expect(windows[2]).toContain("Confirmed");
    const reqs = f.request.mock.calls.map(([r]) => r);
    expect(reqs.filter(r => r.action !== "close").map(r => [r.tool, r.action, r.executionMode])).toEqual([
      ["browser", "open", "sandboxed"], ["browser", "click", "sandboxed"],
      ["desktop", "snapshot", "sandboxed"], ["desktop", "click", "sandboxed"], ["desktop", "snapshot", "sandboxed"],
    ]);
    expect(reqs.filter(r => r.action === "close").map(r => r.tool).sort()).toEqual(["browser", "desktop"]);
    expect(t.status).toBe("ready");
  });

  it("stages skill resources on the selected peer in the ticket's scratch directory", async () => {
    const f = await fixture([
      toolTurn("kulo_skill_read", { id: "browser-automation" }),
      toolTurn("kulo_skill_materialize", { id: "browser-automation" }), reportTurn(),
    ]);
    const t = await f.run();
    const result = allToolResultsText(f.calls().at(-1)!, "kulo_skill_materialize");
    expect(result).toContain(join(t.scratchDir!, "kulo-skills", "browser-automation"));
    expect(result).toContain("snapshot-refs.md");
    expect(result).toContain(device);
  });

  it.each([false, true])("requires a user-bound device for computer tools in shared discussions (bound %s)", async bound => {
    const f = await fixture([discover(), reportTurn()]);
    const member = await f.addMember();
    const topic = await f.hub.collaboration.saveTopic({ title: "讨论", members: [member.id], adminId: member.id });
    const t = await f.run({}, "请核实公开页面的按钮。", topic.id, bound ? device : undefined);
    expect(t.memberExecution).toMatchObject({ scope: "topic", mode: "self", memberId: member.id });
    const ctx = f.calls().at(-1)!;
    expect(collectContextTools(ctx).has("web_fetch")).toBe(true);
    for (const name of [browser, desktop]) expect(collectContextTools(ctx).has(name)).toBe(bound);
    expect(extractSkillCatalog(ctx).includes("desktop-automation")).toBe(bound);
    expect(f.request).not.toHaveBeenCalled();
  });

  it("keeps a delegated member isolated on its own task browser surface", async () => {
    const f = await fixture([discover(), open(), reportTurn()]);
    const member = await f.addMember();
    const t = await f.run({ delegateTo: member.id, tryTransfer: true }, "请让 Analyst 在浏览器中检查页面。");
    const transfer = f.scripted.calls.flatMap(c => allToolResults(c.ctx, "kulo_work"))[0];
    expect(transfer?.isError).toBe(true);
    expect(f.request.mock.calls[0]?.[0]).toMatchObject({ tool: "browser", action: "open", executionMode: "sandboxed" });
    expect(t.status).toBe("ready");
  });

  it.runIf(resolveManagedBrowserExecutable().executablePath)("blocks sandboxed direct member browser from opening loopback 127.0.0.1 (I6)", async () => {
    const page = await createMockHttpServer({
      "/": { headers: { "content-type": "text/html" }, body: `<button onclick="this.textContent='Confirmed'">Start</button>` },
    });
    const f = await fixture([
      discover(), toolTurn(browser, { action: "open", url: page.url }),
      reportTurn("已确认沙箱拦截本地回环地址"),
    ], { realBrowser: true, desktop: false });
    const t = await f.run({ task_kind: "research" }, undefined, (await f.addMember()).topicId);
    const last = f.calls().at(-1)!;
    expect(collectContextTools(last).has(desktop)).toBe(false);
    expect(extractSkillCatalog(last)).not.toContain("desktop-automation");
    const results = allToolResults(last, browser).map(toolResultText);
    expect(results[0]).toContain("PRIVATE_NETWORK_BLOCKED");
    expect(t.status).toBe("ready");
  });

  it("keeps read-only work observable without input or batch writes", async () => {
    const f = await fixture([
      discover(), open(), snapshot(),
      toolTurn(browser, { action: "batch", steps: [{ action: "click", ref: "@e1" }] }),
      toolTurn(desktop, { action: "click", app: "Test App", ref: "@stest:e1" }), reportTurn(),
    ]);
    expect((await f.run({ workspace_mode: "read_only" }, undefined, (await f.addMember()).topicId)).readOnly).toBe(true);
    const ctx = f.calls().at(-1)!;
    expect(allToolResultsText(ctx, browser)).toContain("只读");
    expect(allToolResultsText(ctx, desktop)).toContain("只读");
    expect(f.request.mock.calls.map(([r]) => r.action).sort()).toEqual(["close", "close", "open", "snapshot"]);
  });

  it("stops an already discovered tool when the switch is disabled without disturbing the other one", async () => {
    const f = await fixture([
      discover(), async () => {
        await f.hub.configureComputerUse({ commandId: "disable", expectedRevision: (await f.hub.capabilities.snapshot()).revision,
          browserEnabled: false, desktopEnabled: true });
        return open();
      }, snapshot(), reportTurn(),
    ]);
    await f.run({ delegateTo: (await f.addMember()).id }, "请让 Analyst 核实能用的操作。");
    const ctx = f.calls().at(-1)!;
    expect(collectContextTools(f.calls()[1]!).has(browser)).toBe(true);
    expect(allToolResults(ctx, browser)[0]?.isError).toBe(true);
    expect(f.request.mock.calls.map(([r]) => [r.tool, r.action])).toEqual([["desktop", "snapshot"], ["desktop", "close"]]);
  });

  it("intersects settings and peer capabilities for skills, discovery and other task kinds", async () => {
    const f = await fixture([discover(), reportTurn()], { desktop: false });
    await f.hub.configureComputerUse({ commandId: "off", expectedRevision: (await f.hub.capabilities.snapshot()).revision,
      browserEnabled: false, desktopEnabled: true });
    f.hub._rt.webSearchAvailable = false;
    await f.run({ task_kind: "writing" });
    const ctx = f.calls().at(-1)!;
    expect(extractSkillCatalog(ctx)).not.toMatch(/browser-automation|desktop-automation/);
    for (const name of [browser, desktop, "web_search", "kulo_settings_update", "kulo_host_action", "kulo_dispatch"]) {
      expect(collectContextTools(ctx).has(name)).toBe(false);
    }
    expect(f.request).not.toHaveBeenCalled();
  });

  it("does not advertise a media skill when the member has no generation tool", async () => {
    const f = await fixture([toolTurn("kulo_skill_read", { id: "image-generation" }), reportTurn()]);
    const settings = await f.hub.capabilities.snapshot();
    vi.spyOn(f.hub.capabilities, "snapshot").mockResolvedValue({ ...settings, capabilities: [{
      id: "image", name: "Image", kind: "image", connectionId: "fixture", modelId: "test",
      formats: ["png"], supportsEdit: false, enabled: true, isDefault: true, allowTaskGeneration: true,
      maxOutputs: 1, status: "ready", revision: 1, createdAt: 1, updatedAt: 1,
    }] });
    await f.run();
    const ctx = f.calls().at(-1)!;
    expect(extractSkillCatalog(ctx)).not.toContain("image-generation");
    expect(allToolResults(ctx, "kulo_skill_read")[0]?.isError).toBe(true);
  });

  it("runs the configured web tools but keeps private URLs inside the sandbox boundary", async () => {
    const url = "https://example.com/doc";
    const f = await fixture([
      toolTurn("web_search", { query: "test page" }), toolTurn("web_fetch", { url }),
      toolTurn("web_fetch", { url: "http://127.0.0.1/" }), reportTurn(),
    ]);
    f.hub._rt.webSearchAvailable = true;
    const search = vi.spyOn(f.hub.search, "search").mockResolvedValue({
      query: "test page", planId: "fixture", planName: "Fixture", sources: [{ url, title: "Test page" }], attempts: [],
    });
    const fetch = vi.spyOn(f.hub.search, "fetch").mockResolvedValue({
      url, title: "Test page", content: "fixture page body", truncated: false, sources: [],
    });
    await f.run({ task_kind: "research" });
    const ctx = f.calls().at(-1)!;
    expect(search).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledOnce();
    expect(allToolResultsText(ctx, "web_fetch")).toContain("fixture page body");
    expect(allToolResults(ctx, "web_fetch").at(-1)?.isError).toBe(true);
  });

  it("never adds discovery, capabilities or the worker skill catalog to a preview", async () => {
    const f = await fixture("预览内容");
    const t = await f.run({}, "仅在对话中展示纯文本预览，不写文件。");
    expect(t.memberExecution?.previewOnly).toBe(true);
    const ctx = f.calls()[0]!;
    expect([...collectContextTools(ctx)]).toEqual(["kulo_report"]);
    expect(extractSkillCatalog(ctx)).toBe("");
  });

  it("preserves a desktop surface during request_user and resumes the worker on completion", async () => {
    const f = await fixture([
      discover(), open(), snapshot(),
      toolTurn(desktop, { action: "request_user", app: "Test App", reason: "人工确认测试内容" }),
      reportTurn("等待人工确认", { state: "blocked", question: "请确认桌面内容后点击完成" }),
      discover(), snapshot(), reportTurn("已核对新状态"),
    ]);
    const t = await f.run();
    expect(t).toMatchObject({ status: "waiting" });
    const previews = await f.hub.listComputerPreviews("root");
    const deskPrev = previews.find(p => p.tool === "desktop" && p.userRequest?.reason === "人工确认测试内容");
    expect(deskPrev).toBeDefined();
    expect(deskPrev?.interactive).toBe(false);
    await f.hub.completeComputerUserRequest(deskPrev!.id, "root");
    await waitForTicketStatus(f.hub, t.id, "ready", { requireClean: true, timeoutMs: 6_000 });
    const desktopCalls = f.request.mock.calls.map(([r]) => r).filter(r => r.tool === "desktop");
    expect(desktopCalls.map(r => r.action)).toEqual(["snapshot", "snapshot", "close"]);
    expect(new Set(desktopCalls.map(r => "sessionId" in r && r.sessionId)).size).toBe(1);
    expect(await f.hub.listComputerPreviews("root")).toEqual([]);
  });
});
