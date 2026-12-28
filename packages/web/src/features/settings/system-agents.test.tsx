import type { ExternalClientConnection, WorkspaceAgent } from "@kulo/protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { makeEnvNode, makeSettings, makeTopic } from "../../../test/helpers/fixtures";
import { CollaborationContext } from "../collaboration/context";

const dom = createDomHarness();
const { mount, mockHttp, click, qa, q, fill, find, named, press, toggleSwitch } = dom;
let AgentEditor: typeof import("./agent-editor").AgentEditor;
let AgentsModule: typeof import("./agents-module").AgentsModule;
let TopicEditor: typeof import("../topics/topic-editor").TopicEditor;
let catalog: typeof import("../../kulo-api").providerCatalog;
let scenario = 0;

beforeAll(async () => {
  await dom.setup();
  vi.stubGlobal("Image", window.Image);
  vi.stubGlobal("InputEvent", window.InputEvent ?? Event);
  vi.stubGlobal("FocusEvent", window.FocusEvent ?? Event);
  ({ AgentEditor } = await import("./agent-editor"));
  ({ AgentsModule } = await import("./agents-module"));
  ({ TopicEditor } = await import("../topics/topic-editor"));
  ({ providerCatalog: catalog } = await import("../../kulo-api"));
});
afterEach(async () => { await dom.cleanup(); vi.restoreAllMocks(); });
afterAll(() => dom.teardown());

const agentsPath = "/api/collaboration/agents";
const bg = "/api/assistant/background-model";
const direct = { defaultProvider: "kulo-gateway", defaultModel: "gpt-4.1", thinkingLevel: "medium" as const };
const settings = makeSettings({
  blocks: { model: { value: { ...makeSettings().blocks.model.value, gatewayModels: [
    { id: "gpt-4.1", name: "Direct Chat" }, { id: "gpt-mini", name: "Quick Chat" },
  ] } } },
  externalClients: { chosen: { id: "chosen", kind: "antigravity", envId: "local", verifiedAt: 1, updatedAt: 1,
    models: [{ id: "G4", name: "External client", efforts: ["medium"], isDefault: true }] } },
});
const piModel = "hosted/org/chat";
const pi = (id: string): ExternalClientConnection => ({
  id, kind: "pi", envId: id, updatedAt: 1, verifiedAt: 1,
  models: [{ id: piModel, name: "Pi Chat", efforts: ["off", "medium", "high"], isDefault: true }],
});
const piSelection = (clientId: string, thinkingLevel = "medium", modelId = piModel) => ({
  defaultModel: "", thinkingLevel, mainBrain: { provider: "acp:pi" as const, clientId, modelId, thinkingLevel },
});
const withPi = makeSettings({
  blocks: { roles: { revision: 8 }, model: { value: settings.blocks.model.value } },
  externalClients: {
    ...settings.externalClients, local: pi("local"), laptop: { ...pi("laptop"), models: [
      ...pi("laptop").models, { id: "hosted/fast", name: "Pi Fast", efforts: ["medium"] },
    ] },
    expired: { ...pi("expired"), verifiedAt: undefined }, invalid: { ...pi("invalid"), models: [{ id: "missing-provider", name: "Bad model" }] },
  },
});
const profile = { instructions: "内部角色描述", memory: "内部记忆", revision: 5 };
const kulo: WorkspaceAgent = { ...profile, id: "kulo", name: "Kulo", topicId: "root", assistant: direct, systemRole: "kulo" };
const planner: WorkspaceAgent = { ...profile, id: "orchestrator", name: "管家", topicId: "plan", avatar: "owl", systemRole: "orchestrator" };
const reviewer: WorkspaceAgent = { ...profile, id: "evolver", name: "复盘", topicId: "review", avatar: "mini-astro", systemRole: "evolver", enabled: true };
const ordinary: WorkspaceAgent = { ...profile, id: "custom", name: "Evolver", topicId: "created" };
const off = { backgroundModel: { mode: "off", running: false, revision: 2 } };
const all = [kulo, planner, reviewer, ordinary];
const disabled = { ...reviewer, enabled: false };
const context = (agents = all) => ({ agents, available: true, openTopic: vi.fn(), editAgent: vi.fn(), editTopic: vi.fn(), reload: vi.fn() });

async function open(agent: WorkspaceAgent, routes = {}, members = all, config = settings) {
  catalog.setScope("specialist-" + ++scenario);
  const calls = mockHttp({
    "GET /api/providers": { providers: [] }, ["GET " + bg]: off, ["POST " + agentsPath]: agent,
    "GET /api/avatars/catalog": {}, "GET /api/devices": { currentDeviceId: "local" },
    "POST /api/external-clients/scan": { scannedAt: 1, devices: [], candidates: [] },
    ...(agent.id === "kulo" ? {
      "GET /api/soul?lang=zh-CN": {
        file: "SOUL.md", content: "# SOUL.md\n", exists: false, configured: true,
        version: { directoryRevision: 1, sha256: null }, lastBackup: null,
      },
      "GET /api/personality": { revision: 1, settings: { recentWorkEnabled: true }, soulProposal: null },
    } : {}),
    ...routes,
  });
  const close = vi.fn();
  const render = (view: typeof config, current = agent) => mount(<CollaborationContext.Provider value={context(members.map(a => a.id === agent.id ? current : a))}>
    <AgentEditor id={agent.id} connected settings={view} envs={[makeEnvNode(), makeEnvNode({ id: "laptop", name: "Laptop" })]}
      onSettingsUpdated={vi.fn()} onClose={close} />
  </CollaborationContext.Provider>);
  await render(config);
  return { writes: () => calls.filter(c => c.method !== "GET" && c.path !== "/api/external-clients/scan"), close, calls, render };
}

async function selectLaptop() {
  const panel = q('[role="dialog"][aria-label="选择模型"]');
  await press(q('button[aria-haspopup="listbox"]', panel));
  await click("Laptop", '[role="option"]');
}

describe("built-in specialist Agents", () => {
  it("updates the default in a pristine editor when a shortcut finishes saving, and keeps a dirty draft", async () => {
    const { render } = await open(kulo);
    await render(settings, { ...kulo, revision: 6, assistant: { ...direct, thinkingLevel: "high" } });
    expect(find("高", 'button[aria-haspopup="listbox"]')).toBeTruthy();
    await fill("名称", "New name");
    await render(settings, { ...kulo, revision: 7, assistant: { ...direct, thinkingLevel: "low" } });
    expect(dom.field("名称").value).toBe("New name");
    expect(find("高", 'button[aria-haspopup="listbox"]')).toBeTruthy();
  });

  it.each([kulo, planner, reviewer, ordinary])("saves a change of effort alone for $id without a background prompt", async agent => {
    const { writes } = await open({ ...agent, assistant: direct }, { "GET /api/settings": settings });
    expect(find("默认思考强度", '[data-slot="label"]')).toBeTruthy();
    await click("中", 'button[aria-haspopup="listbox"]');
    expect(qa('[role="option"]').map(el => el.textContent)).toEqual(["关闭", "低", "中", "高"]);
    await click("高", '[role="option"]');
    await click("保存");
    expect(q('[role="alertdialog"]')).toBeNull();
    expect(writes().map(c => c.body)).toEqual([expect.objectContaining({
      id: agent.id, assistant: { ...direct, thinkingLevel: "high" },
    })]);
    expect(writes()[0].body).not.toHaveProperty("allowBackgroundInference");
  });

  it.each([planner, reviewer])("overrides and restores effort while $id follows Kulo's model", async agent => {
    const { writes } = await open(agent);
    await click("跟随 Kulo · 中", 'button[aria-haspopup="listbox"]');
    await click("低", '[role="option"]');
    await click("保存");
    const expected = { id: agent.id, name: agent.name, revision: agent.revision, avatar: agent.avatar,
      expectedModelRevision: settings.blocks.model.revision };
    expect(writes().map(c => c.body)).toEqual([{ ...expected, thinkingLevelOverride: "low" }]);
    await dom.cleanup();
    const reopened = await open({ ...agent, thinkingLevelOverride: "low" });
    await click("低", 'button[aria-haspopup="listbox"]');
    await click("跟随 Kulo · 中", '[role="option"]');
    await click("保存");
    expect(reopened.writes().map(c => c.body)).toEqual([{ ...expected, thinkingLevelOverride: null }]);
  });

  it("keeps the selected effort when pinning a followed model and saves no residual override", async () => {
    const { writes } = await open({ ...reviewer, thinkingLevelOverride: "low" });
    await click("选择模型");
    await click("Direct Chat", '[role="option"]');
    expect(named("低", 'button[aria-haspopup="listbox"]')).toBeTruthy();
    await click("保存");
    expect(writes().map(c => c.body)).toEqual([{
      id: reviewer.id, name: reviewer.name, revision: reviewer.revision, avatar: reviewer.avatar,
      expectedModelRevision: settings.blocks.model.revision, assistant: { ...direct, thinkingLevel: "low" },
    }]);
  });

  it("allows correcting a stale level when only one effort is available", async () => {
    const config = makeSettings({ blocks: { model: { value: { ...settings.blocks.model.value, gatewayModels: [
      { id: direct.defaultModel, name: "Basic", reasoning: false },
    ] } } } });
    const { writes } = await open({ ...reviewer, assistant: direct }, {}, all, config);
    await click("不可用", 'button[aria-haspopup="listbox"]');
    await click("关闭", '[role="option"]');
    await click("保存");
    expect(writes()[0].body).toMatchObject({ assistant: { ...direct, thinkingLevel: "off" } });
  });

  it("excludes unsupported levels when the direct model only has a legacy map", async () => {
    const config = makeSettings({ blocks: { model: { value: { ...settings.blocks.model.value, gatewayModels: [
      { id: direct.defaultModel, name: "Reasoner", thinkingLevelMap: { off: null, low: null } },
    ] } } } });
    await open(reviewer, {}, all, config);
    await click("跟随 Kulo · 中", 'button[aria-haspopup="listbox"]');
    expect(qa('[role="option"]').map(el => el.textContent)).toEqual(["跟随 Kulo · 中", "中", "高"]);
  });

  it("preserves the external client and updates the nested native effort", async () => {
    const config = makeSettings({ externalClients: { chosen: { ...settings.externalClients!.chosen!,
      models: [{ id: "G4", name: "External client", efforts: ["adaptive", "xhigh"] }] } } });
    const mainBrain = { provider: "acp:antigravity" as const, clientId: "chosen", modelId: "G4", thinkingLevel: "adaptive" };
    const { writes } = await open({ ...ordinary, assistant: { defaultModel: "", thinkingLevel: "adaptive", mainBrain } }, {}, all, config);
    await click("自适应", 'button[aria-haspopup="listbox"]');
    expect(qa('[role="option"]').map(el => el.textContent)).toEqual(["自适应", "超高"]);
    await click("超高", '[role="option"]');
    await click("保存");
    expect(writes()[0].body).toMatchObject({ assistant: {
      defaultModel: "", thinkingLevel: "xhigh", mainBrain: { ...mainBrain, thinkingLevel: "xhigh" },
    } });
  });

  it("uses the selected model's custom IDs and clamps on switching to a non-reasoning model", async () => {
    const config = makeSettings({ blocks: { model: { value: { ...settings.blocks.model.value, gatewayModels: [
      { id: direct.defaultModel, name: "Direct Chat", thinkingLevels: [
        { id: "medium", label: "常规", value: "medium" }, { id: "careful", label: "仔细", value: "high" },
      ] },
      { id: "basic", name: "Basic", reasoning: false },
    ] } } } });
    const { writes } = await open({ ...reviewer, assistant: direct }, {}, all, config);
    await click("常规", 'button[aria-haspopup="listbox"]');
    await click("仔细", '[role="option"]');
    await click("保存");
    expect(writes()[0].body).toMatchObject({ assistant: { ...direct, thinkingLevel: "careful" } });
    await dom.cleanup();
    const reopened = await open({ ...reviewer, assistant: { ...direct, thinkingLevel: "careful" } }, {}, all, config);
    await click("选择模型");
    await click("Basic", '[role="option"]');
    expect(named("关闭", 'button[aria-haspopup="listbox"]').hasAttribute("disabled")).toBe(true);
    await click("保存");
    expect(reopened.writes()[0].body).toMatchObject({ assistant: { ...direct, defaultModel: "basic", thinkingLevel: "off" } });
  });

  it.each([planner, reviewer])("keeps $id identifiable after rename and saves only editable fields", async agent => {
    const { writes, close } = await open(agent);
    expect(document.body.textContent).toContain(agent === planner ? "Orchestrator" : "Evolver");
    expect(document.body.textContent).not.toMatch(/AGENT\.md|MEMORY\.md|内部角色描述|内部记忆|从旧角色导入/);
    expect(find("删除", "button")).toBeUndefined();
    expect(q('[role="switch"]')).toBeNull();
    expect(document.body.textContent).toContain("跟随 Kulo");
    await fill("名称", "新名称");
    await click("保存");
    expect(writes().map(c => c.body)).toEqual([{ id: agent.id, revision: 5, name: "新名称", avatar: agent.avatar }]);
    expect(close).toHaveBeenCalledOnce();
  });

  it("keeps an ordinary Agent with a specialist name editable", async () => {
    await open(ordinary);
    expect(named("AGENT.md", '[role="tab"]')).toBeTruthy();
    expect(named("MEMORY.md", '[role="tab"]')).toBeTruthy();
    expect(named("删除")).toBeTruthy();
  });

  it("never grants background use to a removed provider with the same model id", async () => {
    const { writes } = await open({ ...planner, assistant: { ...direct, defaultProvider: "api-removed" } });
    expect(document.body.textContent).toContain("不可用");
    expect(find("允许后台推理", "button")).toBeUndefined();
    expect(writes()).toEqual([]);
  });

  it("excludes Antigravity for specialists and can explicitly restore following Kulo", async () => {
    const { writes, calls } = await open({ ...reviewer, assistant: direct });
    await click("选择模型");
    expect(find("Antigravity", '[role="row"]')).toBeUndefined();
    expect(qa('[role="option"]').map(el => el.textContent)).toEqual(["Direct Chat", "Quick Chat"]);
    await click("跟随 Kulo");
    await click("保存");
    expect(writes()[0]?.body).toEqual({ id: reviewer.id, revision: 5, name: reviewer.name, avatar: reviewer.avatar, assistant: null,
      expectedModelRevision: settings.blocks.model.revision });
    expect(calls.some(c => c.path === bg)).toBe(false);
  });

  it.each(["pi", "antigravity"])("offers a verified %s client for Kulo's own conversation", async kind => {
    const { writes } = await open(kulo, { "GET /api/settings": withPi }, all, withPi);
    await click("选择模型");
    if (kind === "pi") await selectLaptop();
    else await click("Antigravity", '[role="row"]');
    expect(find("Bad model", '[role="option"]')).toBeUndefined();
    await click(kind === "pi" ? "Pi Fast" : "External client", '[role="option"]');
    await click("保存");
    expect(writes()[0].body).toMatchObject({ id: "kulo", assistant: { mainBrain: kind === "pi"
      ? { clientId: "laptop", provider: "acp:pi", modelId: "hosted/fast" }
      : { clientId: "chosen", provider: "acp:antigravity", modelId: "G4" } } });
  });

  it.each([kulo, planner, reviewer])("keeps a stale Pi model explicit until $id selects a valid model", async agent => {
    const config = makeSettings({ externalClients: { local: { ...pi("local"),
      models: [{ id: "legacy", name: "Legacy" }, ...pi("local").models] } } });
    const { writes } = await open({ ...agent, assistant: piSelection("local", "medium", "legacy") }, {
      "GET /api/settings": config,
    }, all, config);
    expect(document.body.textContent).toContain("型号已失效 · legacy");
    expect(find("允许后台推理", "button")).toBeUndefined();
    expect(writes()).toEqual([]);
    await click("选择模型");
    expect(find("Legacy", '[role="option"]')).toBeUndefined();
    await click("Pi Chat", '[role="option"]');
    await click("保存");
    if (agent === planner) await click("仅用于对话", "button", q('[role="alertdialog"]'));
    expect(writes()[0].body).toMatchObject({ id: agent.id, assistant: piSelection("local") });
  });

  it("offers only verified Pi clients alongside direct models and binds Evolver to the selected device", async () => {
    const { writes } = await open(reviewer, {}, all, withPi);
    await click("选择模型");
    expect(qa('[role="option"]').map(el => el.textContent)).toEqual(["Direct Chat", "Quick Chat"]);
    expect(qa('[aria-label="外部 Agent"] [role="row"]').map(el => el.textContent)).toEqual(["Pi"]);
    await selectLaptop();
    expect(qa('[role="option"]').map(el => el.textContent)).toEqual(["Pi Chat", "Pi Fast"]);
    await click("Pi Chat", '[role="option"]');
    await click("中", 'button[aria-haspopup="listbox"]');
    await click("高", '[role="option"]');
    await click("保存");
    expect(writes()[0].body).toMatchObject({ id: reviewer.id, assistant: piSelection("laptop", "high"), expectedRolesRevision: 8 });
    expect(writes()[0].body).not.toHaveProperty("allowBackgroundInference");
  });

  it.each([true, false])("requires a new decision when Orchestrator switches Pi devices (allow=%s)", async allow => {
    const { writes } = await open({ ...planner, assistant: piSelection("local") }, {}, all, withPi);
    await click("选择模型");
    await selectLaptop();
    await click("Pi Chat", '[role="option"]');
    await click("保存");
    const dialog = q('[role="alertdialog"]');
    expect(dialog.textContent).toContain("Laptop");
    expect(dialog.textContent).toContain(piModel);
    expect(dialog.textContent).toContain("发往云端");
    const checkbox = q<HTMLInputElement>('input[type="checkbox"]', dialog);
    expect(checkbox.checked).toBe(false);
    if (allow) await dom.toggleInput(checkbox);
    await click(allow ? "保存并允许" : "仅用于对话", "button", dialog);
    expect(writes()[0].body).toMatchObject({ id: planner.id, assistant: piSelection("laptop"),
      expectedRolesRevision: 8, expectedModelRevision: 1, allowBackgroundInference: allow });
  });

  it("confirms a different Pi model on the same device, but keeps existing consent for an effort-only edit", async () => {
    const pinned = { ...planner, assistant: piSelection("laptop") };
    const { writes } = await open(pinned, {}, all, withPi);
    await click("选择模型");
    await click("Pi Fast", '[role="option"]');
    await click("保存");
    await click("仅用于对话", "button", q('[role="alertdialog"]'));
    expect(writes()[0].body).toMatchObject({ assistant: piSelection("laptop", "medium", "hosted/fast"), allowBackgroundInference: false });
    await dom.cleanup();
    const edit = await open(pinned, {}, all, withPi);
    await click("中", 'button[aria-haspopup="listbox"]');
    await click("高", '[role="option"]');
    await click("保存");
    expect(edit.writes()[0].body).toMatchObject({ assistant: piSelection("laptop", "high"), expectedRolesRevision: 8 });
    expect(edit.writes()[0].body).not.toHaveProperty("allowBackgroundInference");
  });

  it("allows granting background inference only to the pinned Pi connection", async () => {
    const { writes } = await open({ ...planner, assistant: piSelection("laptop") }, {}, all, withPi);
    await click("允许后台推理");
    const dialog = q('[role="alertdialog"]');
    expect(dialog.textContent).toContain("Laptop");
    await click("允许", "button", dialog);
    expect(writes()[0].body).toMatchObject({ allowBackgroundInference: true, expectedRolesRevision: 8 });
    expect(writes()[0].body).not.toHaveProperty("assistant");
    await dom.cleanup();
    await open({ ...planner, assistant: piSelection("expired") }, {}, all, withPi);
    expect(document.body.textContent).toContain("连接已失效");
    expect(find("允许后台推理", "button")).toBeUndefined();
  });

  it("sends the Pi connection revision seen at confirmation even if the roster changes", async () => {
    const { writes, render } = await open({ ...planner, assistant: piSelection("laptop") }, {
      ["POST " + agentsPath]: () => Response.json({ code: "collaboration_changed", error: "Conflict" }, { status: 409 }),
    }, all, withPi);
    await click("允许后台推理");
    await render(makeSettings({ ...withPi, blocks: { ...withPi.blocks, roles: { revision: 9 } } }));
    await click("允许", "button", q('[role="alertdialog"]'));
    expect(writes()[0].body).toMatchObject({ allowBackgroundInference: true, expectedRolesRevision: 8 });
    expect(named("允许后台推理").hasAttribute("disabled")).toBe(true);
    expect(named("重新加载")).toBeTruthy();
  });

  it("opens the specialist editor for an existing Pi without inheriting Kulo's external account", async () => {
    const { workspaceComposerSetup } = await import("../collaboration/workspace");
    const topic = makeTopic({ id: planner.topicId, collaboration: { kind: "direct", members: [planner.id], revision: 2 } });
    const team = context([{ ...kulo, assistant: piSelection("local") }, planner]);
    const config = makeSettings({ externalClients: withPi.externalClients, blocks: { model: {
      value: { ...withPi.blocks.model.value, defaultModel: "", gatewayDisabled: true },
    } } });
    const openModels = vi.fn();
    workspaceComposerSetup(topic, team, undefined, config, openModels).onConfigure?.();
    expect(team.editAgent).toHaveBeenCalledWith(planner.id);
    expect(openModels).not.toHaveBeenCalled();
    await open(planner, {}, team.agents, config);
    expect(find("允许后台推理", "button")).toBeUndefined();
    await click("选择模型");
    expect(named("跟随 Kulo")).toBeTruthy();
    expect(qa('[role="option"]').map(el => el.textContent)).toEqual(["Pi Chat"]);
    await selectLaptop();
    expect(qa('[role="option"]').map(el => el.textContent)).toEqual(["Pi Chat", "Pi Fast"]);
  });

  it.each([true, false])("requires an explicit background decision (allow=%s) on a model change", async allow => {
    const { writes } = await open(planner);
    await click("选择模型");
    await click("Quick Chat", '[role="option"]');
    await click("保存");
    const dialog = q('[role="alertdialog"]');
    expect(dialog.textContent).toContain("发往云端");
    expect(dialog.textContent).toContain("gpt-mini");
    expect(writes()).toEqual([]);
    const checkbox = q<HTMLInputElement>('input[type="checkbox"]', dialog);
    expect(checkbox.checked).toBe(false);
    if (allow) await dom.toggleInput(checkbox);
    await click(allow ? "保存并允许" : "仅用于对话", "button", dialog);
    expect(writes().map(c => c.body)).toEqual([{
      id: planner.id, revision: 5, name: planner.name, avatar: planner.avatar,
      assistant: { ...direct, defaultModel: "gpt-mini" }, allowBackgroundInference: allow,
      expectedModelRevision: settings.blocks.model.revision,
    }]);
  });

  it.each([true, false])("can grant or pause background inference without rebinding the model (allow=%s)", async allow => {
    const { writes } = await open(planner, { ["GET " + bg]: allow ? off : {
      backgroundModel: { mode: "kulo-provider", running: true, revision: 12 },
    } });
    const title = allow ? "允许后台推理" : "暂停后台推理";
    await click(title);
    await click("取消", "button", q('[role="alertdialog"]'));
    expect(writes()).toEqual([]);
    await click(title);
    await click(allow ? "允许" : "暂停", "button", q('[role="alertdialog"]'));
    expect(writes().map(c => c.body)).toEqual([{
      id: planner.id, revision: 5, name: planner.name, avatar: planner.avatar, allowBackgroundInference: allow,
      ...(allow && { expectedModelRevision: settings.blocks.model.revision }),
    }]);
  });

  it("requires fresh confirmation if the model endpoint changed while the decision was open", async () => {
    const changed = Response.json({ code: "collaboration_changed", error: "Conflict" }, { status: 409 });
    const { writes, close } = await open(planner, {
      ["POST " + agentsPath]: () => changed,
      ["GET " + agentsPath]: [kulo, { ...planner, revision: 6, name: "新名称" }],
      "GET /api/settings": settings,
    });
    await click("允许后台推理");
    await click("允许", "button", q('[role="alertdialog"]'));
    expect(close).not.toHaveBeenCalled();
    expect(named("允许后台推理").hasAttribute("disabled")).toBe(true);
    await click("重新加载");
    expect(dom.field("名称").value).toBe("新名称");
    expect(writes()).toHaveLength(1);
    expect(q('[role="alertdialog"]')).toBeNull();
  });

  it("blocks an ambiguous model switch after a read failure, without blocking a rename", async () => {
    const read = vi.fn().mockReturnValueOnce(Response.json({ error: "未能读取原配置" }, { status: 503 }))
      .mockReturnValueOnce({ backgroundModel: { mode: "local-managed", engine: "ollama", modelId: "local", running: true, revision: 10 } });
    const { writes } = await open(planner, { ["GET " + bg]: read });
    await fill("名称", "新名称");
    expect(named("保存").hasAttribute("disabled")).toBe(false);
    await click("选择模型");
    await click("Quick Chat", '[role="option"]');
    expect(named("保存").hasAttribute("disabled")).toBe(true);
    await click("重试");
    await click("保存");
    expect(q('[role="alertdialog"]').textContent).toContain("保存后将停止原托管模型");
    expect(writes()).toEqual([]);
  });

  it("keeps the previous managed model after stopping and rechecks its revision on a conflict", async () => {
    const old = { engine: "ollama", modelId: "local-model" };
    const active = { backgroundModel: { ...old, mode: "local-managed", running: true, revision: 8 } };
    const stopped = { backgroundModel: { ...old, mode: "off", running: false, revision: 9 } };
    const { writes } = await open(planner, {
      ["GET " + bg]: active,
      ["POST " + bg]: vi.fn().mockReturnValueOnce(stopped).mockReturnValueOnce(Response.json({ error: "conflict" }, { status: 409 })),
    });
    expect(writes()).toEqual([]);
    expect(find("允许后台推理", "button")).toBeUndefined();
    await click("停止");
    await click("允许后台推理");
    expect(q('[role="alertdialog"]').textContent).toContain("替换原托管配置");
    await click("取消", "button", q('[role="alertdialog"]'));
    await click("重新启动");
    expect(writes().map(c => c.body)).toEqual([
      { mode: "off", expectedRevision: 8 },
      { mode: "local-managed", ...old, confirmed: true, expectedRevision: 9 },
    ]);
    expect(document.body.textContent).toContain("模型已在其他窗口更新");
    expect(named("停止")).toBeTruthy();
  });

  it("keeps direct chat setup scoped to the current specialist, including an external-only Kulo", async () => {
    const { workspaceComposerSetup } = await import("../collaboration/workspace");
    const topic = makeTopic({ id: planner.topicId, collaboration: { kind: "direct", members: [planner.id], revision: 2 } });
    const external: WorkspaceAgent = { ...kulo, assistant: { defaultModel: "", thinkingLevel: "off",
      mainBrain: { provider: "acp:antigravity", clientId: "chosen", modelId: "G4", thinkingLevel: "off" } } };
    const team = context([external, planner]);
    const openModels = vi.fn();
    const empty = makeSettings({ blocks: { model: { value: { ...settings.blocks.model.value, defaultModel: "" } } } });
    workspaceComposerSetup(topic, team, undefined, empty, openModels).onConfigure?.();
    expect(openModels).toHaveBeenCalledOnce();
    expect(team.editAgent).not.toHaveBeenCalled();
    expect(workspaceComposerSetup(topic, team, undefined, settings, openModels)).toEqual({});
    expect(workspaceComposerSetup(topic, context([kulo, planner]), undefined, empty, openModels)).toEqual({});
    const bound = context([external, { ...planner, assistant: direct }]);
    expect(workspaceComposerSetup(topic, bound, undefined, empty, openModels)).toEqual({});
    const { writes } = await open({ ...planner, assistant: direct }, {}, team.agents, empty);
    await click("选择模型");
    await click("跟随 Kulo");
    await click("保存");
    const dialog = q('[role="alertdialog"]');
    expect(dialog.textContent).toContain("没有可跟随的直连模型");
    expect(q('[role="checkbox"]', dialog)).toBeNull();
    await click("保存", "button", dialog);
    expect(writes()[0]?.body).toMatchObject({ assistant: null, allowBackgroundInference: false });
  });

  it("keeps stale drafts, group mentions and attachments from reaching disabled targets", async () => {
    const { getFrozenTargetUnavailableReason } = await import("../chat/modal-footer-composer");
    const { verifyDraftTargets, workspaceDraft } = await import("../chat/workspace-draft");
    const topic = makeTopic({ id: disabled.topicId, collaboration: { kind: "direct", members: [disabled.id], revision: 2, enabled: false } });
    expect(getFrozenTargetUnavailableReason({ topicId: topic.id, targetKind: "file" }, { topics: [topic] })).toContain("已关闭");
    expect(() => verifyDraftTargets({}, topic, all)).toThrow("已关闭");
    const group = makeTopic({ collaboration: { kind: "topic", members: [kulo.id, disabled.id], revision: 3 } });
    const draft = workspaceDraft("@复盘 继续", group, all);
    expect(() => verifyDraftTargets(draft, group, [kulo, disabled])).toThrow("已关闭");
    expect(verifyDraftTargets(workspaceDraft("@Kulo 继续", group, all), group, [kulo, disabled]).workspaceMentions?.[0].id).toBe("kulo");
  });

  it("keeps built-ins first and naturally sorts custom names only in the Agent settings table", async () => {
    catalog.setScope("specialist-" + ++scenario);
    mockHttp({ "GET /api/providers": { providers: [] } });
    const ten = { ...ordinary, id: "ten", name: "Agent 10" };
    const two = { ...ordinary, id: "two", name: "Agent 2" };
    const ctx = context([ordinary, disabled, ten, planner, two, kulo]);
    const original = [...ctx.agents];
    await mount(<CollaborationContext.Provider value={ctx}>
      <AgentsModule settings={settings} connected />
    </CollaborationContext.Provider>);
    const table = named("Agent", '[role="grid"]');
    expect(qa('[role="columnheader"]', table).map(cell => cell.textContent)).toEqual(["名称", "模型", "启用", "操作"]);
    expect(qa('[role="rowheader"]', table).map(cell => cell.textContent)).toEqual(["Kulo", "管家", "复盘", "Agent 2", "Agent 10", "Evolver"]);
    const rows = qa("tbody tr", table);
    expect(rows.map(row => row.children[1].textContent)).toEqual([
      expect.stringContaining("Direct Chat"), "跟随 Kulo", "跟随 Kulo", "未选择", "未选择", "未选择",
    ]);
    expect(rows.map((row, index) => {
      const input = q<HTMLInputElement>('[role="switch"]', row.children[2]);
      return {
        index,
        checked: input.checked,
        disabled: input.disabled,
      };
    })).toEqual([
      { index: 0, checked: true, disabled: true },
      { index: 1, checked: true, disabled: true },
      { index: 2, checked: false, disabled: false },
      { index: 3, checked: true, disabled: false },
      { index: 4, checked: true, disabled: false },
      { index: 5, checked: true, disabled: false },
    ]);
    expect(named("设置 Evolver", "button", table).closest("td")).toBe(rows[5].children[3]);
    await click("设置 Evolver");
    expect(ctx.editAgent).toHaveBeenCalledExactlyOnceWith(ordinary.id);
    expect(ctx.agents).toEqual(original);
  });

  it("keeps the Evolver switch outside the edit button and submits only the enabled change", async () => {
    catalog.setScope("specialist-" + ++scenario);
    const calls = mockHttp({ "GET /api/providers": { providers: [] }, ["GET " + bg]: off, ["POST " + agentsPath]: disabled });
    const ctx = context();
    await mount(<CollaborationContext.Provider value={ctx}>
      <AgentsModule settings={settings} connected />
    </CollaborationContext.Provider>);
    const list = named("Agent", '[role="grid"]');
    const switches = qa<HTMLInputElement>('[role="switch"]', list);
    expect(switches).toHaveLength(all.length);
    for (const sw of switches) expect(sw.closest("button")).toBeNull();
    for (const label of ["Kulo 始终启用", "管家 始终启用"]) {
      const input = named(label, "label", list).querySelector<HTMLInputElement>('input[role="switch"]')!;
      expect(input.checked).toBe(true);
      expect(input.disabled).toBe(true);
    }
    const evolverSwitch = named("启用 复盘", "label", list).querySelector<HTMLInputElement>('input[role="switch"]')!;
    expect(evolverSwitch.checked).toBe(true);
    expect(evolverSwitch.disabled).toBe(false);
    await toggleSwitch("启用 复盘", list);
    expect(ctx.editAgent).not.toHaveBeenCalled();
    expect(calls.filter(c => c.method === "POST").map(c => c.body)).toEqual([{ id: "evolver", revision: 5, name: "复盘", enabled: false }]);
    await click("设置 复盘");
    expect(ctx.editAgent).toHaveBeenCalledExactlyOnceWith("evolver");
  });

  it.each([true, false])("toggles a custom Agent by identity without posting private documents (enabled=%s)", async enabled => {
    catalog.setScope("specialist-" + ++scenario);
    const agent = { ...ordinary, enabled };
    const ctx = context([planner, reviewer, agent]);
    const calls = mockHttp({ "GET /api/providers": { providers: [] }, ["POST " + agentsPath]: { ...agent, enabled: !enabled } });
    await mount(<CollaborationContext.Provider value={ctx}>
      <AgentsModule settings={settings} connected />
    </CollaborationContext.Provider>);
    const input = named("启用 Evolver", "label").querySelector<HTMLInputElement>('input[role="switch"]')!;
    expect(input.disabled).toBe(false);
    expect(input.checked).toBe(enabled);
    await toggleSwitch("启用 Evolver");
    expect(ctx.editAgent).not.toHaveBeenCalled();
    expect(calls.filter(c => c.method === "POST").map(c => c.body)).toEqual([
      { id: "custom", revision: 5, name: "Evolver", enabled: !enabled },
    ]);
  });

  it.each([kulo, planner, reviewer, ordinary])("shows SOUL.md before AGENT.md only for Kulo and omits legacy navigation for $id", async agent => {
    catalog.setScope("specialist-" + ++scenario);
    const defaultSoul = "# SOUL.md\n\n_You're not a chatbot. You're becoming someone._\n";
    const calls = mockHttp({
      "GET /api/providers": { providers: [] },
      ["GET " + bg]: off,
      "GET /api/soul?lang=zh-CN": { file: "SOUL.md", content: defaultSoul, exists: false, configured: true, version: { directoryRevision: 1, sha256: null }, lastBackup: null },
      "GET /api/personality": { revision: 1, settings: { recentWorkEnabled: true }, soulProposal: null },
    });
    const ctx = context();
    const close = vi.fn();
    await mount(<CollaborationContext.Provider value={ctx}>
      <AgentEditor id={agent.id} connected settings={settings} envs={[]} onSettingsUpdated={vi.fn()} onClose={close} />
    </CollaborationContext.Provider>);
    expect(find("助理身份", "button")).toBeUndefined();
    expect(find("打开原话题", "button")).toBeUndefined();
    if (agent === kulo) {
      expect(qa('[role="tab"]').map(el => el.textContent?.trim())).toEqual(["基本信息", "SOUL.md", "AGENT.md", "MEMORY.md"]);
    } else if (agent === ordinary) {
      expect(qa('[role="tab"]').map(el => el.textContent?.trim())).toEqual(["基本信息", "AGENT.md", "MEMORY.md"]);
    }
    expect(calls.filter(c => c.method !== "GET")).toEqual([]);
  });

  it("keeps the old switch state after a conflict and requires a reload before retrying", async () => {
    catalog.setScope("specialist-" + ++scenario);
    const calls = mockHttp({
      "GET /api/providers": { providers: [] },
      ["POST " + agentsPath]: () => Response.json({ code: "collaboration_changed", error: "Conflict" }, { status: 409 }),
    });
    const ctx = { ...context([planner, disabled]), reload: vi.fn(async () => {}) };
    await mount(<CollaborationContext.Provider value={ctx}>
      <AgentsModule settings={settings} connected />
    </CollaborationContext.Provider>);
    await toggleSwitch("启用 复盘");
    const input = named("启用 复盘", "label").querySelector<HTMLInputElement>('input[role="switch"]')!;
    expect(input.checked).toBe(false);
    expect(input.hasAttribute("disabled")).toBe(true);
    await click("重新加载");
    expect(ctx.reload).toHaveBeenCalledOnce();
    expect(calls.filter(c => c.method === "POST").map(c => c.body)).toEqual([{ id: "evolver", revision: 5, name: "复盘", enabled: true }]);
  });

  it("keeps disabled participants in existing groups but excludes them from new groups, items and member menus", async () => {
    const parent = makeTopic({ id: "parent", collaboration: { kind: "topic", members: ["evolver", "kulo"], adminId: "evolver", revision: 1 } });
    const render = (options: { id?: string; parentId?: string }) => mount(
      <CollaborationContext.Provider value={context([kulo, planner, disabled, ordinary])}>
        <TopicEditor {...options} activeTopicId={disabled.topicId} topics={[parent]} projects={[]} envs={[]} connected
          onProjectsChange={vi.fn()} onTopicsChange={vi.fn()} onClose={vi.fn()} />
      </CollaborationContext.Provider>);
    await render({});
    expect(find("移除 复盘", "button")).toBeUndefined();
    await click("添加成员");
    expect(find("复盘", '[role="menuitem"]')).toBeUndefined();
    expect(find("Evolver", '[role="menuitem"]')).toBeTruthy();
    await dom.unmount();
    await render({ parentId: parent.id });
    expect(find("移除 复盘", "button")).toBeUndefined();
    expect(named("移除 Kulo")).toBeTruthy();
    await dom.unmount();
    await render({ id: parent.id });
    expect(named("移除 复盘")).toBeTruthy();
    await press(q('button[aria-haspopup="listbox"]'));
    expect(qa('[role="option"]').map(el => el.textContent)).toEqual(["无", "Kulo"]);
  });
});
