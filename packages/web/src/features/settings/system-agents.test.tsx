import { EXTERNAL_AGENT_COMPLETION_CAPABILITY, type ExternalClientConnection, type WorkspaceAgent } from "@kulo/protocol";
import { act } from "react";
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
const revisions = { memberRevision: 5, backgroundRevision: 2, modelRevision: settings.blocks.model.revision, rolesRevision: settings.blocks.roles.revision };
const combined = {
  ...off, subconsciousModel: { ...revisions, primaryRevision: 5, assistant: null, consent: "pending" },
};
const all = [kulo, planner, reviewer, ordinary];
const disabled = { ...reviewer, enabled: false };
const context = (agents = all) => ({ agents, available: true, openTopic: vi.fn(), editAgent: vi.fn(), editTopic: vi.fn(), reload: vi.fn() });

async function open(agent: WorkspaceAgent, routes = {}, members = all, config = settings) {
  catalog.setScope("specialist-" + ++scenario);
  const calls = mockHttp({
    "GET /api/providers": { providers: [] }, ["GET " + bg]: off, ["POST " + agentsPath]: agent,
    "GET /api/avatars/catalog": {}, "GET /api/devices": { currentDeviceId: "local" },
    "POST /api/external-clients/scan": { scannedAt: 1, devices: [], candidates: [] },
    ...(agent.id === "kulo" || agent.id === "orchestrator" ? {
      "GET /api/settings": config,
      "GET /api/soul?lang=zh-CN": {
        file: "SOUL.md", content: "# SOUL.md\n", exists: false, configured: true,
        version: { directoryRevision: 1, sha256: null }, lastBackup: null,
      },
      "GET /api/personality": { revision: 1, settings: { recentWorkEnabled: true }, soulProposal: null },
    } : {}),
    ...routes,
  });
  const close = vi.fn();
  const render = (view: typeof config, current = agent, connected = true, laptop = makeEnvNode({
    id: "laptop", name: "Laptop", capabilities: [EXTERNAL_AGENT_COMPLETION_CAPABILITY],
  })) => mount(<CollaborationContext.Provider value={context(members.map(a => a.id === agent.id ? current : a))}>
    <AgentEditor id={agent.id} connected={connected} settings={view} envs={[makeEnvNode({ kind: "local" }), laptop]}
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
  it("shows the saved primary and its follower in Kulo without exposing an extra built-in Agent", async () => {
    const { writes } = await open(kulo, { ["GET " + bg]: combined });
    expect(named("选择主模型").textContent).toBe("Direct Chat");
    expect(named("选择潜意识模型").textContent).toBe("跟随主模型 · Direct Chat");
    expect(qa('button[aria-haspopup="listbox"]').map(el => el.getAttribute("aria-label")))
      .toEqual(["主模型思考强度", "潜意识模型思考强度"]);
    expect(qa('.kulo-agent-model-grid [data-slot="label"] [aria-hidden="true"]').map(el => el.textContent))
      .toEqual(["思考强度", "思考强度"]);
    expect(writes()).toEqual([]);
  });
  it("updates the default in a pristine editor when a shortcut finishes saving, and keeps a dirty draft", async () => {
    const { render } = await open(kulo);
    await render(settings, { ...kulo, revision: 6, assistant: { ...direct, thinkingLevel: "high" } });
    expect(find("高", 'button[aria-haspopup="listbox"]')).toBeTruthy();
    await fill("名称", "New name");
    await render(settings, { ...kulo, revision: 7, assistant: { ...direct, thinkingLevel: "low" } });
    expect(dom.field("名称").value).toBe("New name");
    expect(find("高", 'button[aria-haspopup="listbox"]')).toBeTruthy();
  });

  it.each([kulo, reviewer, ordinary])("saves a change of effort alone for $id without a background prompt", async agent => {
    const { writes } = await open({ ...agent, assistant: direct }, { "GET /api/settings": settings });
    expect(find(agent === kulo ? "思考强度" : "默认思考强度", '[data-slot="label"]')).toBeTruthy();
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

  it.each([reviewer])("overrides and restores effort while $id follows Kulo's model", async agent => {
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

  it.each([reviewer])("keeps $id identifiable after rename and saves only editable fields", async agent => {
    const { writes, close } = await open(agent);
    expect(document.body.textContent).toContain("Evolver");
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
    const { writes } = await open(kulo, { ["GET " + bg]: { ...combined, subconsciousModel: { ...combined.subconsciousModel,
      assistant: { ...direct, defaultProvider: "api-removed" } } } });
    expect(document.body.textContent).toContain("不可用");
    expect(find("允许使用潜意识模型", "button")).toBeUndefined();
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
    await click("选择主模型");
    if (kind === "pi") await selectLaptop();
    else await click("Antigravity", '[role="row"]');
    expect(find("Bad model", '[role="option"]')).toBeUndefined();
    await click(kind === "pi" ? "Pi Fast" : "External client", '[role="option"]');
    await click("保存");
    expect(writes()[0].body).toMatchObject({ id: "kulo", assistant: { mainBrain: kind === "pi"
      ? { clientId: "laptop", provider: "acp:pi", modelId: "hosted/fast" }
      : { clientId: "chosen", provider: "acp:antigravity", modelId: "G4" } } });
  });

  it.each([kulo, reviewer])("keeps a stale Pi model explicit until $id selects a valid model", async agent => {
    const config = makeSettings({ externalClients: { local: { ...pi("local"),
      models: [{ id: "legacy", name: "Legacy" }, ...pi("local").models] } } });
    const { writes } = await open({ ...agent, assistant: piSelection("local", "medium", "legacy") }, {
      "GET /api/settings": config,
    }, all, config);
    expect(document.body.textContent).toContain("型号已失效 · legacy");
    expect(find("允许使用潜意识模型", "button")).toBeUndefined();
    expect(writes()).toEqual([]);
    await click(agent === kulo ? "选择主模型" : "选择模型");
    expect(find("Legacy", '[role="option"]')).toBeUndefined();
    await click("Pi Chat", '[role="option"]');
    await click("保存");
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

  const comboPi = { ...combined, subconsciousModel: { ...combined.subconsciousModel, rolesRevision: 8 } };
  const fixedPi = (device: string) => ({ ...comboPi, subconsciousModel: { ...comboPi.subconsciousModel, assistant: piSelection(device) } });
  const active = { ...combined, backgroundModel: { mode: "kulo-provider", running: true, revision: 2 },
    subconsciousModel: { ...combined.subconsciousModel, consent: "granted" } };
  const changeModel = async (label: string, primary = false) => {
    await click(primary ? "选择主模型" : "选择潜意识模型");
    await click(label, '[role="option"]');
  };
  const decision = () => q('[role="alertdialog"]');
  const effortTriggers = () => qa('button[aria-haspopup="listbox"]');

  it("hides Pi provider suffixes in both fields but preserves model qualifiers and full picker names", async () => {
    const ultra = "google-ai-ultra/gemini-4-neon";
    const local = { ...pi("local"), models: [
      { id: ultra, name: "Gemini 4 Neon (Google AI Ultra)", efforts: ["medium"] },
      { id: piModel, name: "Chat (preview) (hosted)", efforts: ["medium"] },
    ] };
    await open({ ...kulo, assistant: piSelection("local", "medium", ultra) }, { ["GET " + bg]: fixedPi("local") },
      all, { ...withPi, externalClients: { local } });
    expect(named("选择主模型").textContent).toBe("Gemini 4 Neon");
    expect(named("选择潜意识模型").textContent).toBe("Chat (preview)");
    await click("选择潜意识模型");
    expect(qa('[role="option"]').map(el => el.textContent)).toEqual(["Gemini 4 Neon (Google AI Ultra)", "Chat (preview) (hosted)"]);
  });

  it("confirms the exact Pi model and device before saving a subconscious-only edit", async () => {
    const { writes } = await open(kulo, { ["GET " + bg]: fixedPi("local") }, all, withPi);
    expect(named("选择潜意识模型").textContent).toBe("Pi Chat");
    await click("选择潜意识模型");
    expect(q('[role="row"][aria-selected="true"]').textContent).toBe("Pi");
    expect(find("Antigravity", '[role="row"]')).toBeUndefined();
    await selectLaptop();
    await click("Pi Chat", '[role="option"]');
    expect(named("选择潜意识模型").textContent).toBe("Pi Chat");
    await click("保存");
    const dialog = decision();
    expect(dialog.textContent).toContain("Laptop");
    expect(dialog.textContent).toContain(piModel);
    expect(dialog.textContent).toContain("发往云端");
    expect(writes()).toEqual([]);
    expect(dialog.textContent).not.toContain("暂停");
    await click("允许并保存", "button", dialog);
    expect(writes().map(c => c.body)).toEqual([{ id: kulo.id, revision: 5, subconsciousModel: {
      ...revisions, rolesRevision: 8, assistant: piSelection("laptop"), consent: "grant",
    } }]);
  });

  it("confirms a different Pi model on the same device, keeping consent when only its effort changes", async () => {
    const saved = fixedPi("laptop");
    const pinned = { ["GET " + bg]: { ...active, subconsciousModel: { ...saved.subconsciousModel, consent: "granted" } } };
    const { writes } = await open(kulo, pinned, all, withPi);
    await changeModel("Pi Fast");
    await click("保存");
    await click("允许并保存", "button", decision());
    expect(writes()[0].body).toMatchObject({ subconsciousModel: {
      assistant: piSelection("laptop", "medium", "hosted/fast"), consent: "grant",
    } });
    await dom.cleanup();
    const edit = await open(kulo, pinned, all, withPi);
    await press(effortTriggers()[1]);
    await click("高", '[role="option"]');
    await click("保存");
    expect(edit.writes()[0].body).toEqual({ id: "kulo", revision: 5, subconsciousModel: {
      ...revisions, rolesRevision: 8, assistant: piSelection("laptop", "high"),
    } });
  });

  it("can grant only the exact pinned Pi connection, with its original client revision", async () => {
    const { writes } = await open(kulo, { ["GET " + bg]: fixedPi("laptop") }, all, withPi);
    await click("保存");
    expect(decision().textContent).toContain("Laptop");
    await click("允许并保存", "button", decision());
    expect(writes()[0].body).toMatchObject({ subconsciousModel: { assistant: piSelection("laptop"), consent: "grant", rolesRevision: 8 } });
    expect(writes()[0].body).not.toHaveProperty("assistant");
    await dom.cleanup();
    await open(kulo, { ["GET " + bg]: fixedPi("expired") }, all, withPi);
    expect(document.body.textContent).toContain("连接已失效");
    expect(named("保存").hasAttribute("disabled")).toBe(true);
  });

  it("does not authorize a replacement Pi installation when connections change under an open confirmation", async () => {
    const { writes, render } = await open(kulo, { ["GET " + bg]: fixedPi("laptop") }, all, withPi);
    await click("保存");
    await render(makeSettings({ ...withPi, blocks: { ...withPi.blocks, roles: { revision: 9 } } }));
    expect(named("允许并保存", "button", decision()).hasAttribute("disabled")).toBe(true);
    await click("取消", "button", decision());
    expect(named("重新加载")).toBeTruthy();
    expect(writes()).toEqual([]);
  });

  it("redirects a legacy planner deep link to Kulo and follows the saved Pi, without granting anything", async () => {
    const { workspaceComposerSetup } = await import("../collaboration/workspace");
    const topic = makeTopic({ id: planner.topicId, collaboration: { kind: "direct", members: [planner.id], revision: 2 } });
    const team = context([{ ...kulo, assistant: piSelection("local") }, planner]);
    const openModels = vi.fn();
    workspaceComposerSetup(topic, team, undefined, withPi, openModels).onConfigure?.();
    expect(team.editAgent).toHaveBeenCalledWith("kulo");
    expect(openModels).not.toHaveBeenCalled();
    const { writes } = await open(planner, { ["GET " + bg]: comboPi }, team.agents, withPi);
    expect(dom.field("名称").value).toBe("Kulo");
    expect(named("选择潜意识模型").textContent).toContain("跟随主模型 · Pi Chat");
    expect(document.getElementById(named("选择潜意识模型").getAttribute("aria-describedby")!)?.textContent).toContain("Pi · Local Mac · Pi Chat");
    await click("选择潜意识模型");
    expect(named("跟随主模型")).toBeTruthy();
    expect(qa('[role="option"]').map(el => el.textContent)).toEqual(["Pi Chat"]);
    await selectLaptop();
    expect(qa('[role="option"]').map(el => el.textContent)).toEqual(["Pi Chat", "Pi Fast"]);
    expect(writes()).toEqual([]);
  });

  it("uses one confirmed write for primary changes and the current follower", async () => {
    const { writes, close } = await open(kulo, { ["GET " + bg]: active });
    await changeModel("Quick Chat", true);
    expect(named("选择潜意识模型").textContent).toContain("Quick Chat");
    await click("保存");
    expect(decision().textContent).toContain("发往云端");
    expect(decision().textContent).toContain("gpt-mini");
    expect(writes()).toEqual([]);
    await click("取消", "button", decision());
    expect(named("选择主模型").textContent).toContain("Quick Chat");
    expect(named("选择潜意识模型").textContent).toContain("Quick Chat");
    expect(close).not.toHaveBeenCalled();
    await click("保存");
    expect(decision().textContent).not.toContain("暂停");
    await click("允许并保存", "button", decision());
    expect(writes().map(c => c.body)).toEqual([expect.objectContaining({
      id: kulo.id, revision: 5, assistant: { ...direct, defaultModel: "gpt-mini" },
      subconsciousModel: { ...revisions, assistant: null, thinkingLevelOverride: null, consent: "grant" },
    })]);
    expect(close).toHaveBeenCalledOnce();
  });

  it("keeps an authorized model enabled without offering an off or pause action", async () => {
    const { writes } = await open(kulo, { ["GET " + bg]: active });
    expect(find("暂停潜意识模型", "button")).toBeUndefined();
    expect(named("保存").hasAttribute("disabled")).toBe(true);
    await click("选择潜意识模型");
    expect(q('[role="dialog"][aria-label="选择模型"]').textContent).not.toMatch(/不启用|暂停|停用|恢复/);
    expect(writes()).toEqual([]);
  });

  it.each(["pending", "declined", "stale"])("confirms a %s follower on Save without extra controls or profile writes", async consent => {
    const { writes } = await open(kulo, { ["GET " + bg]: { ...combined, subconsciousModel: { ...combined.subconsciousModel, consent } } });
    expect(document.body.textContent).toContain(consent === "stale" ? "原授权已失效" : "潜意识模型待授权");
    expect(document.body.textContent).not.toMatch(/暂停|恢复|不启用/);
    expect(find("允许使用潜意识模型", "button")).toBeUndefined();
    expect(named("保存").hasAttribute("disabled")).toBe(false);
    expect(writes()).toEqual([]);
    await click("保存");
    expect(decision().textContent).not.toMatch(/暂停|恢复/);
    await click("取消", "button", decision());
    expect(writes()).toEqual([]);
    await click("保存");
    await click("允许并保存", "button", decision());
    expect(writes().map(c => c.body)).toEqual([{
      id: "kulo", revision: 5,
      subconsciousModel: { ...revisions, assistant: null, thinkingLevelOverride: null, consent: "grant" },
    }]);
  });

  it("keeps the selected model when pinning the same destination and does not change it on a primary edit", async () => {
    const { writes } = await open(kulo, { ["GET " + bg]: active });
    await changeModel("Direct Chat");
    expect(named("选择潜意识模型").textContent).not.toContain("跟随");
    await changeModel("Quick Chat", true);
    expect(named("选择潜意识模型").textContent).toContain("Direct Chat");
    await click("保存");
    expect(decision()).toBeNull();
    expect(writes().map(c => c.body)).toEqual([expect.objectContaining({
      id: "kulo", assistant: { ...direct, defaultModel: "gpt-mini" }, subconsciousModel: { ...revisions, assistant: direct },
    })]);
  });

  it("preserves explicit thinking effort for a follower until the user restores inheritance", async () => {
    const { writes } = await open(kulo, { ["GET " + bg]: active });
    await press(effortTriggers()[1]);
    await click("低", '[role="option"]');
    await press(effortTriggers()[0]);
    await click("高", '[role="option"]');
    expect(effortTriggers().map(el => el.textContent)).toEqual(["高", "低"]);
    await click("保存");
    expect(writes()[0].body).toMatchObject({ assistant: { ...direct, thinkingLevel: "high" },
      subconsciousModel: { ...revisions, assistant: null, thinkingLevelOverride: "low" } });
    expect(writes()[0].body?.subconsciousModel).not.toHaveProperty("consent");
    await dom.cleanup();
    const reopened = await open(kulo, { ["GET " + bg]: { ...active, subconsciousModel: {
      ...active.subconsciousModel, thinkingLevelOverride: "low",
    } } });
    await press(effortTriggers()[1]);
    await click("跟随主模型 · 中", '[role="option"]');
    await click("保存");
    expect(reopened.writes()[0].body).toEqual({ id: "kulo", revision: 5,
      subconsciousModel: { ...revisions, assistant: null, thinkingLevelOverride: null } });
  });

  it("requires explicit correction when a new primary no longer supports the follower's chosen effort", async () => {
    const config = makeSettings({ blocks: { model: { value: { ...settings.blocks.model.value,
      gatewayModels: [...settings.blocks.model.value.gatewayModels!, { id: "basic", name: "Basic", reasoning: false }],
    } } } });
    const { writes } = await open(kulo, { ["GET " + bg]: { ...active, subconsciousModel: {
      ...active.subconsciousModel, thinkingLevelOverride: "low",
    } } }, all, config);
    await changeModel("Basic", true);
    expect(document.body.textContent).toContain("原思考强度不适用于此模型");
    expect(named("保存").hasAttribute("disabled")).toBe(true);
    await press(effortTriggers()[1]);
    await click("跟随主模型 · 关闭", '[role="option"]');
    expect(effortTriggers()).toHaveLength(1);
    await click("保存");
    await click("允许并保存", "button", decision());
    expect(writes()[0].body).toMatchObject({
      assistant: { ...direct, defaultModel: "basic", thinkingLevel: "off" },
      subconsciousModel: { ...revisions, assistant: null, thinkingLevelOverride: null, consent: "grant" },
    });
  });

  it("keeps both edits through a disconnect and never resends consent on a refresh failure", async () => {
    let offline = true;
    const { writes, render, close } = await open(kulo, {
      ["GET " + bg]: combined,
      "GET /api/settings": () => offline ? Response.json({ error: "Offline" }, { status: 503 }) : settings,
    });
    await fill("名称", "新名字");
    await changeModel("Quick Chat");
    await render(settings, kulo, false);
    expect(named("保存").hasAttribute("disabled")).toBe(true);
    await render(settings);
    expect(dom.field("名称").value).toBe("新名字");
    expect(named("选择潜意识模型").textContent).toContain("Quick Chat");
    await click("保存");
    await click("允许并保存", "button", decision());
    expect(close).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("已保存 Agent");
    offline = false;
    await click("重试");
    expect(writes()).toHaveLength(1);
    expect(close).toHaveBeenCalledOnce();
  });

  it("prevents using an offline or unsupported Pi while preserving a follower's source", async () => {
    const owner = { ...kulo, assistant: piSelection("laptop") };
    const { writes, render } = await open(owner, { ["GET " + bg]: comboPi }, all, withPi);
    await render(withPi, owner, true, makeEnvNode({ id: "laptop", name: "Laptop", online: false }));
    expect(document.body.textContent).toContain("所选设备离线");
    expect(named("选择潜意识模型").textContent).toContain("跟随主模型 · Pi Chat");
    expect(named("保存").hasAttribute("disabled")).toBe(true);
    await render(withPi, owner, true, makeEnvNode({ id: "laptop", name: "Laptop" }));
    expect(document.body.textContent).toContain("请更新所选设备");
    expect(named("保存").hasAttribute("disabled")).toBe(true);
    await render(withPi, owner);
    expect(named("保存").hasAttribute("disabled")).toBe(false);
    expect(writes()).toEqual([]);
  });

  it("requires confirmation of the new destination even after a legacy pause", async () => {
    const { writes } = await open(kulo, { ["GET " + bg]: { ...combined, subconsciousModel: {
      ...combined.subconsciousModel, consent: "declined",
    } } });
    await changeModel("Quick Chat", true);
    await click("保存");
    expect(decision().textContent).toContain("gpt-mini");
    expect(writes()).toEqual([]);
    await click("允许并保存", "button", decision());
    expect(writes()[0].body?.subconsciousModel).toMatchObject({ assistant: null, consent: "grant" });
  });

  it("preserves both draft rows until explicit reload after a stale model approval", async () => {
    let latest = combined;
    const { writes, close } = await open(kulo, {
      ["GET " + bg]: () => latest,
      ["POST " + agentsPath]: () => Response.json({ code: "collaboration_changed", error: "Conflict" }, { status: 409 }),
      ["GET " + agentsPath]: [{ ...kulo, revision: 6, name: "新名称" }, planner],
    });
    await fill("名称", "我的新名称");
    await changeModel("Quick Chat");
    await click("保存");
    await click("允许并保存", "button", decision());
    expect(close).not.toHaveBeenCalled();
    expect(dom.field("名称").value).toBe("我的新名称");
    expect(named("选择潜意识模型").textContent).toContain("Quick Chat");
    expect(named("保存").hasAttribute("disabled")).toBe(true);
    latest = { ...combined, subconsciousModel: { ...combined.subconsciousModel, primaryRevision: 6 } };
    await click("重新加载");
    await click("重新加载", "button", decision());
    expect(dom.field("名称").value).toBe("新名称");
    expect(named("选择潜意识模型").textContent).toContain("Direct Chat");
    expect(writes()).toHaveLength(1);
    expect(decision()).toBeNull();
  });

  const managed = (revision: number, running = true) => ({
    backgroundModel: { engine: "ollama", modelId: "local-model", mode: "local-managed", running, revision, error: running ? undefined : "启动失败" },
    subconsciousModel: { ...combined.subconsciousModel, managed: true, backgroundRevision: revision },
  });
  it("allows independent changes and retries a failed read before replacing a managed model", async () => {
    const read = vi.fn().mockReturnValueOnce(Response.json({ error: "未能读取原配置" }, { status: 503 }))
      .mockReturnValue(managed(10));
    const { writes } = await open(kulo, { ["GET " + bg]: read });
    await fill("名称", "新名称");
    expect(named("保存").hasAttribute("disabled")).toBe(false);
    expect(find("选择潜意识模型", "button")).toBeUndefined();
    await changeModel("Quick Chat", true);
    expect(named("保存").hasAttribute("disabled")).toBe(true);
    await click("重试");
    await changeModel("Quick Chat");
    await click("保存");
    expect(decision().textContent).toContain("保存后将停止并替换原托管模型");
    expect(writes()).toEqual([]);
  });

  it("lets an old stopped installation be replaced without offering a resume action", async () => {
    const view = managed(9, false);
    const { writes } = await open(kulo, { ["GET " + bg]: { ...view, backgroundModel: {
      ...view.backgroundModel, mode: "off", error: undefined,
    } } });
    expect(document.body.textContent).not.toMatch(/暂停|恢复|不启用|重试启动/);
    await changeModel("Quick Chat");
    await click("保存");
    expect(decision().textContent).toContain("允许并保存");
    expect(writes()).toEqual([]);
  });

  it("only retries a failed managed model, and refreshes on a conflict without offering to stop it", async () => {
    let current = managed(9, false);
    const { writes } = await open(kulo, {
      ["GET " + bg]: () => current,
      ["POST " + bg]: () => {
        current = managed(10);
        return Response.json({ error: "conflict" }, { status: 409 });
      },
    });
    expect(writes()).toEqual([]);
    expect(find("允许使用潜意识模型", "button")).toBeUndefined();
    await click("重试启动");
    expect(writes().map(c => c.body)).toEqual([
      { mode: "local-managed", engine: "ollama", modelId: "local-model", confirmed: true, expectedRevision: 9 },
    ]);
    expect(document.body.textContent).toContain("模型已在其他窗口更新");
    expect(find("停止", "button")).toBeUndefined();
    expect(find("重试启动", "button")).toBeUndefined();
  });

  it("leaves the primary editable and keeps cancel available during a deployment", async () => {
    const view = managed(8);
    const { writes } = await open(kulo, { ["GET " + bg]: { ...view, backgroundModel: {
      ...view.backgroundModel, job: { status: "running", operation: "deploy" },
    } }, ["POST " + bg]: off });
    expect(named("选择潜意识模型").hasAttribute("disabled")).toBe(true);
    expect(named("选择主模型").hasAttribute("disabled")).toBe(false);
    await changeModel("Quick Chat", true);
    expect(named("保存").hasAttribute("disabled")).toBe(false);
    await click("取消部署");
    expect(writes().map(c => c.body)).toEqual([{ mode: "cancel-deployment", expectedRevision: 8 }]);
  });

  it("can cancel a restart in this editor while its long-running POST is still pending", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let finish: ((reply: unknown) => void) | undefined;
    const stopped = managed(11, false);
    const { writes } = await open(kulo, {
      ["GET " + bg]: () => finish ? { ...stopped, backgroundModel: {
        ...stopped.backgroundModel, job: { status: "running", operation: "deploy" },
      } } : stopped,
      ["POST " + bg]: (body: { mode: string }) => {
        if (body.mode === "local-managed") return new Promise(resolve => { finish = resolve; });
        finish?.(stopped);
        finish = undefined;
        return stopped;
      },
    });
    await click("重试启动");
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(named("选择主模型").hasAttribute("disabled")).toBe(false);
    expect(named("选择潜意识模型").hasAttribute("disabled")).toBe(true);
    await click("取消部署");
    expect(writes().map(c => c.body)).toEqual([
      { mode: "local-managed", engine: "ollama", modelId: "local-model", confirmed: true, expectedRevision: 11 },
      { mode: "cancel-deployment", expectedRevision: 11 },
    ]);
    expect(named("重试启动").hasAttribute("disabled")).toBe(false);
  });

  it.each(["legacy", "forbidden"])("saves the primary on its own for a %s connection without a second write", async kind => {
    const { writes } = await open(kulo, { ["GET " + bg]: kind === "legacy" ? off : { ...combined, canManageHub: false } });
    expect(document.body.textContent).toContain(kind === "legacy" ? "升级 Hub" : "没有管理潜意识模型的权限");
    await changeModel("Quick Chat", true);
    await click("保存");
    expect(writes()).toHaveLength(1);
    expect(writes()[0].body).not.toHaveProperty("subconsciousModel");
    expect(writes()[0].body).toMatchObject({ id: kulo.id, assistant: { ...direct, defaultModel: "gpt-mini" } });
  });

  it("requires an eligible independent choice before switching a follower to Antigravity", async () => {
    const { writes } = await open(kulo, { ["GET " + bg]: active });
    await click("选择主模型");
    await click("Antigravity", '[role="row"]');
    await click("External client", '[role="option"]');
    expect(named("保存").hasAttribute("disabled")).toBe(true);
    expect(document.body.textContent).toContain("请选择");
    expect(writes()).toEqual([]);
    await changeModel("Direct Chat");
    await click("保存");
    expect(writes()[0].body).toMatchObject({ assistant: { mainBrain: { provider: "acp:antigravity" } },
      subconsciousModel: { assistant: direct } });
  });

  it("repairs an unsupported follower without silently using the old direct model or editing a pinned one", async () => {
    const external: WorkspaceAgent = { ...kulo, assistant: { defaultModel: "", thinkingLevel: "medium",
      mainBrain: { provider: "acp:antigravity", clientId: "chosen", modelId: "G4", thinkingLevel: "medium" } } };
    const { writes } = await open(external, { ["GET " + bg]: combined });
    expect(named("选择潜意识模型").textContent).not.toContain("Direct Chat");
    expect(document.body.textContent).toContain("Antigravity 暂不支持");
    await click("选择潜意识模型");
    expect(named("跟随主模型").hasAttribute("disabled")).toBe(true);
    expect(find("Antigravity", '[role="row"]')).toBeUndefined();
    await click("Quick Chat", '[role="option"]');
    await click("保存");
    await click("允许并保存", "button", decision());
    expect(writes()[0].body).toEqual({ id: "kulo", revision: 5,
      subconsciousModel: { ...revisions, assistant: { ...direct, defaultModel: "gpt-mini" }, consent: "grant" } });
    await dom.cleanup();
    const pinned = await open(external, { ["GET " + bg]: { ...active, subconsciousModel: { ...active.subconsciousModel, assistant: direct } } });
    expect(named("选择潜意识模型").textContent).toContain("Direct Chat");
    await click("选择主模型");
    await press(q('[aria-label="API 与订阅"] [role="row"]'));
    await click("Quick Chat", '[role="option"]');
    await click("保存");
    expect(pinned.writes()[0].body).not.toHaveProperty("subconsciousModel");
  });

  it("keeps stale drafts, group mentions and attachments from reaching disabled targets", async () => {
    const { getFrozenTargetUnavailableReason } = await import("../chat/modal-footer-composer");
    const { verifyDraftTargets, workspaceDraft } = await import("../chat/workspace-draft");
    const topic = makeTopic({ id: disabled.topicId, collaboration: { kind: "direct", members: [disabled.id], revision: 2, enabled: false } });
    expect(getFrozenTargetUnavailableReason({ topicId: topic.id, targetKind: "file" }, { topics: [topic] })).toContain("已关闭");
    expect(() => verifyDraftTargets({}, topic, all)).toThrow("已关闭");
    const group = makeTopic({ collaboration: { kind: "topic", members: [kulo.id, disabled.id], revision: 3 } });
    const draft = workspaceDraft("@复盘 继续", group, [{ id: disabled.id, name: "复盘", start: 0, end: 3 }]);
    expect(() => verifyDraftTargets(draft, group, [kulo, disabled])).toThrow("已关闭");
    expect(verifyDraftTargets(workspaceDraft("@复盘 继续", group), group, [kulo, disabled]).workspaceMentions).toBeUndefined();
    const main = workspaceDraft("@Kulo 继续", group, [{ id: kulo.id, name: "Kulo", start: 0, end: 5 }]);
    expect(verifyDraftTargets(main, group, [kulo, disabled]).workspaceMentions?.[0].id).toBe("kulo");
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
    expect(qa('[role="rowheader"]', table).map(cell => cell.textContent)).toEqual(["Kulo", "复盘", "Agent 2", "Agent 10", "Evolver"]);
    const rows = qa("tbody tr", table);
    expect(rows.map(row => row.children[1].textContent)).toEqual([
      expect.stringContaining("Direct Chat"), "跟随 Kulo", "未选择", "未选择", "未选择",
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
      { index: 1, checked: false, disabled: false },
      { index: 2, checked: true, disabled: false },
      { index: 3, checked: true, disabled: false },
      { index: 4, checked: true, disabled: false },
    ]);
    expect(named("设置 Evolver", "button", table).closest("td")).toBe(rows[4].children[3]);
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
    expect(switches).toHaveLength(all.length - 1);
    expect(find("管家 始终启用", "label", list)).toBeUndefined();
    for (const sw of switches) expect(sw.closest("button")).toBeNull();
    const input = named("Kulo 始终启用", "label", list).querySelector<HTMLInputElement>('input[role="switch"]')!;
    expect(input.checked).toBe(true);
    expect(input.disabled).toBe(true);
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

  it.each([kulo, reviewer, ordinary])("shows SOUL.md before AGENT.md only for Kulo and omits legacy navigation for $id", async agent => {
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
