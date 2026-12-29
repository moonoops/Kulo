import { act } from "react";
import type * as P from "@kulo/protocol";
import { defaultRolePresets } from "@kulo/protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { makeRole, makeSettings, makeTopic } from "../../../test/helpers/fixtures";
import { CollaborationContext } from "../collaboration/context";
import { chatModelPicker } from "./main-brain-provider-options";

const dom = createDomHarness();
const { mount, mockHttp, click, qa, q, field, fill, find, named, press } = dom;
let AgentEditor: typeof import("./agent-editor").AgentEditor;
let BuiltinMemorySection: typeof import("./builtin-memory-section").BuiltinMemorySection;

beforeAll(async () => {
  await dom.setup();
  vi.stubGlobal("Image", window.Image);
  ({ AgentEditor } = await import("./agent-editor"));
  ({ BuiltinMemorySection } = await import("./builtin-memory-section"));
});
afterEach(async () => {
  await dom.cleanup();
  vi.restoreAllMocks();
});
afterAll(() => dom.teardown());

const agent: P.WorkspaceAgent = {
  id: "coder", name: "Coder", avatar: "gameboy-bot", topicId: "chat-coder", revision: 3,
  instructions: "负责开发", memory: "先核对目标",
};
const prefs = { revision: 5, text: "优先给出结论" };
const changed = () => Response.json({ code: "collaboration_changed", error: "Conflict" }, { status: 409 });
const agents = "/api/collaboration/agents";
const preferences = "/api/collaboration/preferences";
const textarea = () => q<HTMLTextAreaElement>("textarea");

async function writeNote(value: string) {
  const el = textarea();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function openEditor(id?: string, options: {
  connected?: boolean; topics?: P.TopicSummary[]; editTopic?: (id?: string) => void; onCreated?: (id: string) => void;
  primaryAssistant?: P.TopicAssistant; settings?: P.KuloSettingsView;
} = {}) {
  const close = vi.fn();
  await mount(
    <CollaborationContext.Provider value={{ agents: [agent, { ...agent, id: "kulo", name: "Kulo", assistant: options.primaryAssistant }],
      available: true, editAgent: vi.fn(), editTopic: options.editTopic ?? vi.fn(), openTopic: vi.fn(), reload: vi.fn() }}>
      <AgentEditor id={id} connected={options.connected ?? true} settings={options.settings ?? null} envs={[]} onSettingsUpdated={vi.fn()}
        topics={options.topics} onCreated={options.onCreated} onClose={close} />
    </CollaborationContext.Provider>,
  );
  return close;
}

describe("Agent settings", () => {
  const old = makeRole("legacy-code", "Coder", {
    prompt: "核对文档和示例", allowSubagents: true, readOnly: false, provider: "old-provider", modelId: "legacy-model",
    externalClientId: "old-client", dispatchPolicy: { defaultFor: ["coding"] },
  });
  const legacySettings = () => makeSettings({
    blocks: { roles: { value: { ...defaultRolePresets("zh-CN"), [old.id]: old } } },
    externalClients: { chosen: { id: "chosen", kind: "antigravity", envId: "local", verifiedAt: 1, updatedAt: 1,
      models: [{ id: "G4", name: "Current model", efforts: ["medium"], isDefault: true }] } },
  });
  const importRole = async () => {
    await click("从旧角色导入");
    await press(qa('button[aria-haspopup="listbox"]').at(-1)!);
    expect(qa('[role="option"]')).toHaveLength(1);
    await click("Coder", '[role="option"]');
  };

  it("offers legacy templates only on creation and only for changed text", async () => {
    mockHttp({ "GET /api/providers": { providers: [] } });
    await openEditor(agent.id, { settings: legacySettings() });
    expect(find("从旧角色导入", "button")).toBeUndefined();
    await dom.cleanup();
    await openEditor(undefined, { settings: makeSettings({ blocks: { roles: { value: defaultRolePresets("zh-CN") } } }) });
    expect(find("从旧角色导入", "button")).toBeUndefined();
  });

  it("imports the text only, rejects a matching name, and requires a fresh model choice", async () => {
    const calls = mockHttp({ "GET /api/providers": { providers: [] }, ["POST " + agents]: { ...agent, id: "new-agent" },
      "POST /api/external-clients/scan": { scannedAt: 1, devices: [{ id: "local", name: "Computer", online: true }], candidates: [] } });
    const assistant = { defaultProvider: "api-b", defaultModel: "test-b", thinkingLevel: "off" } satisfies P.TopicAssistant;
    const settings = legacySettings();
    const original = structuredClone(settings);
    await openEditor(undefined, { settings, primaryAssistant: assistant });
    expect(named("从旧角色导入").getAttribute("aria-expanded")).toBe("false");
    await importRole();
    expect(field("名称").value).toBe(agent.name);
    expect(document.body.textContent).toContain("名称已使用");
    expect(named("创建").hasAttribute("disabled")).toBe(true);
    await fill("名称", "开发协助");
    expect(named("创建").hasAttribute("disabled")).toBe(true);
    expect(document.body.textContent).toContain("请重新选择模型");
    await click("选择模型");
    await click("Current model", '[role="option"]');
    await click("AGENT.md", '[role="tab"]');
    expect(textarea().value).toBe(old.prompt);
    await click("MEMORY.md", '[role="tab"]');
    expect(textarea().value).toBe("");
    await click("创建");
    expect(settings).toStrictEqual(original);
    const writes = calls.filter(c => c.method !== "GET" && c.path !== "/api/external-clients/scan");
    expect(writes.map(c => c.key)).toEqual(["POST " + agents]);
    expect(writes[0]!.body).toEqual({
      name: "开发协助", instructions: old.prompt, memory: "", avatar: expect.any(String),
      assistant: expect.objectContaining({ mainBrain: expect.objectContaining({ clientId: "chosen", modelId: "G4" }) }),
    });
  });

  it("lets the user cancel before replacing a draft with a legacy role", async () => {
    mockHttp({ "GET /api/providers": { providers: [] } });
    await openEditor(undefined, { settings: legacySettings() });
    await fill("名称", "已有草稿");
    await importRole();
    await click("取消", "button", q('[role="alertdialog"]'));
    expect(field("名称").value).toBe("已有草稿");
  });

  it("preselects the primary account for a new Agent without a live default option", async () => {
    const calls = mockHttp({ ["POST " + agents]: agent });
    const assistant = { defaultProvider: "api-b", defaultModel: "test-b", thinkingLevel: "off" } satisfies P.TopicAssistant;
    await openEditor(undefined, { primaryAssistant: assistant });
    expect(document.body.textContent).toContain("test-b");
    expect(document.body.textContent).not.toContain("跟随默认模型");
    await fill("名称", "设计");
    await click("创建");
    expect(calls[0].body).toMatchObject({ assistant });
  });

  it("keeps an existing unassigned Agent empty and lets the composer open its own settings after onboarding", async () => {
    const { workspaceComposerSetup } = await import("../collaboration/workspace");
    const primary = { ...agent, id: "kulo", assistant: { defaultProvider: "api-a", defaultModel: "test-a", thinkingLevel: "off" as const } };
    await openEditor(agent.id, { primaryAssistant: primary.assistant });
    expect(document.body.textContent).toContain("未选择");
    expect(document.body.textContent).not.toContain("test-a");
    const firstChat = { settings: null, clientId: "test", onSettingsUpdated: vi.fn(), onOpenSettings: vi.fn() };
    const topic = makeTopic({ id: agent.topicId, collaboration: { kind: "direct", members: [agent.id], revision: 1 } });
    const workspace = { agents: [agent, primary], editAgent: vi.fn() };
    expect(workspaceComposerSetup(topic, workspace, firstChat)).toEqual({ firstChat });
    workspaceComposerSetup(topic, workspace).onConfigure?.();
    expect(workspace.editAgent).toHaveBeenCalledWith(agent.id);
    const group = makeTopic({ collaboration: { kind: "topic", members: [agent.id, primary.id], revision: 1 } });
    expect(workspaceComposerSetup(group, workspace, firstChat)).toEqual({});
  });

  it("keeps both documents across tab changes and saves a single revision", async () => {
    const calls = mockHttp({ ["POST " + agents]: { ...agent, revision: 4 } });
    const close = await openEditor(agent.id);
    expect(named("保存").hasAttribute("disabled")).toBe(true);
    await fill("名称", " Coder 2 ");
    await click("AGENT.md", '[role="tab"]');
    expect(textarea().value).toBe(agent.instructions);
    await writeNote("构建并测试");
    await click("MEMORY.md", '[role="tab"]');
    expect(textarea().value).toBe(agent.memory);
    await writeNote("上一次评审");
    await click("基本信息", '[role="tab"]');
    expect(field("名称").value).toBe(" Coder 2 ");
    await click("保存");
    expect(calls).toHaveLength(1);
    expect(calls[0].body).toEqual({
      id: "coder", revision: 3, name: "Coder 2", avatar: agent.avatar, assistant: null,
      instructions: "构建并测试", memory: "上一次评审",
    });
    expect(close).toHaveBeenCalledOnce();
  });

  it("blocks duplicates and never submits an id when creating an Agent", async () => {
    const calls = mockHttp({ ["POST " + agents]: agent });
    const onCreated = vi.fn();
    await openEditor(undefined, { onCreated });
    for (const name of [" coder ", "Ｃｏｄｅｒ", "@help", "ＡＬＬ", "全员"]) {
      await fill("名称", name);
      expect(named("创建").hasAttribute("disabled")).toBe(true);
    }
    await fill("名称", "设计");
    await click("创建");
    expect(calls[0].body).toMatchObject({ name: "设计", instructions: "", memory: "" });
    expect(calls[0].body).not.toHaveProperty("id");
    expect(calls[0].body).not.toHaveProperty("revision");
    expect(calls[0].body?.avatar).not.toBe(agent.avatar);
    expect(onCreated).toHaveBeenCalledWith(agent.topicId);
  });

  it("requires a decision before discarding a conflicting draft, then uses the latest revision", async () => {
    let conflict = true;
    const calls = mockHttp({
      ["POST " + agents]: () => conflict ? changed() : agent,
      ["GET " + agents]: [{ ...agent, revision: 4, name: "New Coder" }],
    });
    const close = await openEditor(agent.id);
    await fill("名称", "草稿");
    await click("保存");
    expect(close).not.toHaveBeenCalled();
    expect(field("名称").value).toBe("草稿");
    expect(named("保存").hasAttribute("disabled")).toBe(true);
    await click("重新加载");
    expect(calls).toHaveLength(1);
    await click("重新加载", "button", q('[role="alertdialog"]'));
    expect(field("名称").value).toBe("New Coder");
    conflict = false;
    await fill("名称", "Coder 3");
    await click("保存");
    expect(calls.at(-1)?.body).toMatchObject({ revision: 4, name: "Coder 3" });
    expect(close).toHaveBeenCalledOnce();
  });

  it("protects the main Agent and prevents offline saves", async () => {
    const calls = mockHttp({});
    await openEditor("kulo", { connected: false });
    expect(find("删除", "button")).toBeUndefined();
    await fill("名称", "离线");
    expect(named("保存").hasAttribute("disabled")).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("retries a failed Kulo settings refresh without resubmitting a successful edit", async () => {
    let disconnected = true;
    const calls = mockHttp({
      ["POST " + agents]: { ...agent, id: "kulo", topicId: "root", revision: 4 },
      "GET /api/settings": () => disconnected ? Response.json({ error: "Offline" }, { status: 503 }) : makeSettings(),
      "GET /api/soul?lang=zh-CN": {
        file: "SOUL.md", content: "# SOUL.md\n", exists: false, configured: true,
        version: { directoryRevision: 1, sha256: null }, lastBackup: null,
      },
      "GET /api/personality": { revision: 1, settings: { recentWorkEnabled: true }, soulProposal: null },
    });
    const close = await openEditor("kulo");
    await fill("名称", "助理");
    await click("保存");
    expect(close).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("已保存 Agent");
    disconnected = false;
    await click("重试");
    expect(calls.map(c => c.key)).toEqual([
      "GET /api/soul?lang=zh-CN", "GET /api/personality", "POST " + agents, "GET /api/settings", "GET /api/settings",
    ]);
    expect(close).toHaveBeenCalledOnce();
  });

  it("opens the affected topic when the Agent is its only member", async () => {
    const calls = mockHttp({});
    const editTopic = vi.fn();
    const topic = makeTopic({ title: "相册", collaboration: { kind: "topic", members: [agent.id], revision: 1 } });
    await openEditor(agent.id, { topics: [topic], editTopic });
    await click("删除");
    expect(q('[role="alertdialog"]').textContent).toContain("相册");
    await click("去查看");
    expect(editTopic).toHaveBeenCalledWith(topic.id);
    expect(calls).toHaveLength(0);
  });

  it("uses the main avatar and the generic Agent preset for members without explicit portraits", async () => {
    const { TopicAvatar } = await import("../topics/topic-avatar");
    const members = [
      { ...agent, id: "kulo", avatar: undefined, name: "主助理" },
      { ...agent, avatar: undefined },
    ];
    await mount(<TopicAvatar title="话题" agents={members} members={["kulo", agent.id]} size={32} />);
    expect(qa(".kulo-workspace-avatar .kulo-cat-avatar")).toHaveLength(2);
    expect(qa(".kulo-cat-avatar")[1].dataset.appearance).toBe("gameboy-bot");
    expect(document.body.textContent).not.toContain("主助理");
  });

  it("confirms deletion, explains why the only member cannot be removed, and allows retry", async () => {
    let last = true;
    const calls = mockHttp({
      ["DELETE " + agents + "/coder"]: () => last ? Response.json({ code: "last_member", error: "Conflict" }, { status: 409 }) : {},
    });
    const close = await openEditor(agent.id);
    await click("删除");
    expect(calls).toHaveLength(0);
    await click("删除", "button", q('[role="alertdialog"]'));
    expect(calls[0].body).toEqual({ revision: 3 });
    expect(document.body.textContent).toContain("唯一成员");
    expect(close).not.toHaveBeenCalled();
    last = false;
    await click("删除");
    await click("删除", "button", q('[role="alertdialog"]'));
    expect(close).toHaveBeenCalledOnce();
  });

  it("applies avatar picks only after confirmation, then only on save", async () => {
    const calls = mockHttp({ "GET /api/avatars/catalog": {}, ["POST " + agents]: agent });
    await openEditor(agent.id);
    const choices = () => qa('.kulo-workspace-avatar-grid button[aria-pressed="false"]');
    await click("更换头像");
    await press(choices()[0]);
    await click("取消", "button", qa('[role="dialog"]').at(-1));
    expect(named("保存").hasAttribute("disabled")).toBe(true);
    await click("更换头像");
    await press(choices()[0]);
    await click("确定");
    expect(calls.every((call) => call.method === "GET")).toBe(true);
    await click("保存");
    expect(calls.at(-1)?.body?.avatar).toBeTruthy();
    expect(calls.at(-1)?.body?.avatar).not.toBe(agent.avatar);
  });

  it("binds equal model ids to the selected external client", async () => {
    const { agentModelSelection } = await import("./agent-model-field");
    const client = (id: string): P.ExternalClientConnection => ({
      id, envId: id, kind: "antigravity", verifiedAt: 1, updatedAt: 1,
      models: [{ id: "G4", name: "Shared model", efforts: ["medium"], isDefault: true }],
    });
    const picker = chatModelPicker(makeSettings().blocks.model.value, [], { a: client("a"), b: client("b") });
    for (const id of ["a", "b"]) {
      expect(agentModelSelection(picker, JSON.stringify(["client:" + id, "G4"]), "medium")).toMatchObject({
        mainBrain: { provider: "acp:antigravity", clientId: id, modelId: "G4" },
      });
    }
    expect(agentModelSelection(picker, JSON.stringify(["client:a", "gone"]), "medium")).toBeUndefined();
  });

  it("drops unsupported effort and old provider settings when switching an Agent's model", async () => {
    const { agentModelSelection } = await import("./agent-model-field");
    const client: P.ExternalClientConnection = {
      id: "chosen", envId: "local", kind: "antigravity", verifiedAt: 1, updatedAt: 1,
      models: [{ id: "fast", name: "Fast", efforts: ["low", "medium"] },
        { id: "fixed", name: "Fixed", effortCapability: "unsupported" }],
    };
    const picker = chatModelPicker(makeSettings().blocks.model.value, [], { chosen: client }, [], "member");
    for (const [modelId, thinkingLevel] of [["fast", "medium"], ["fixed", "off"]]) {
      expect(agentModelSelection(picker, JSON.stringify(["client:chosen", modelId]), "xhigh")).toEqual({
        defaultModel: "", thinkingLevel,
        mainBrain: { provider: "acp:antigravity", clientId: "chosen", modelId, thinkingLevel },
      });
    }
  });

  it("roundtrips third-party avatars without losing legacy choices", async () => {
    const { personalAvatarUrl, personalAvatarValue } = await import("../personal-bots/personal-bot-avatar");
    for (const url of ["icon:code", "icon:avatar-gameboy-bot", "/api/uploads/att_example", "https://example.org/p.png", ""]) {
      expect(personalAvatarUrl(personalAvatarValue(url))).toBe(url);
    }
  });
});

const memoryOff = { enabled: false, revision: 1, clearTargetEpoch: 2, appliedClearEpoch: 2, engineEpoch: 1, clearedAt: null };

describe("USER.md", () => {
  afterEach(async () => {
    // Let AppModal restore focus before the test document is removed.
    await new Promise(requestAnimationFrame);
  });

  it("loads global user preferences only from the last memory row and saves it even when built-in memory is off", async () => {
    const calls = mockHttp({
      ["GET " + preferences]: prefs,
      ["PUT " + preferences]: { text: "简短回答", revision: 6 },
    });
    const dirty = vi.fn();
    await mount(<BuiltinMemorySection initialState={memoryOff} onDirtyChange={dirty} />);
    expect(calls).toHaveLength(0);
    expect(textarea()).toBeNull();
    expect(named("编辑用户全局偏好").closest(".kulo-settings-row")).toBe(q('[aria-label="记忆选项"]').lastElementChild);
    await click("编辑用户全局偏好");
    expect(q('[role="dialog"]').textContent).toContain("用户全局偏好（USER.md）");
    expect(textarea().value).toBe(prefs.text);
    expect(textarea().getAttribute("maxLength")).toBe("16000");
    await writeNote("简短回答");
    expect(dirty).toHaveBeenLastCalledWith(true);
    await click("保存");
    expect(calls[1].body).toEqual({ revision: 5, text: "简短回答" });
    expect(dirty).toHaveBeenLastCalledWith(false);
    expect(q('[role="dialog"]')).toBeNull();
  });

  it("confirms dismissal of a draft and reads the latest version on reopen", async () => {
    let latest = prefs;
    const calls = mockHttp({ ["GET " + preferences]: () => latest });
    await mount(<BuiltinMemorySection initialState={memoryOff} />);
    await click("编辑用户全局偏好");
    await writeNote("草稿");
    await click("取消");
    await click("继续编辑");
    expect(textarea().value).toBe("草稿");
    await click("关闭");
    await click("放弃更改");
    expect(textarea()).toBeNull();
    latest = { revision: 6, text: "" };
    await click("编辑用户全局偏好");
    expect(textarea().value).toBe("");
    expect(calls.map(call => call.method)).toEqual(["GET", "GET"]);
  });

  it("preserves a stale preference draft until explicit reload", async () => {
    let latest = prefs;
    mockHttp({ ["GET " + preferences]: () => latest, ["PUT " + preferences]: changed });
    await mount(<BuiltinMemorySection initialState={memoryOff} />);
    await click("编辑用户全局偏好");
    await writeNote("旧草稿");
    latest = { revision: 6, text: "刚保存的内容" };
    await click("保存");
    expect(textarea().value).toBe("旧草稿");
    await click("重新加载");
    await click("取消", "button", q('[role="alertdialog"]'));
    expect(textarea().value).toBe("旧草稿");
    const focus = vi.spyOn(textarea(), "focus");
    await click("重新加载");
    await click("重新加载", "button", q('[role="alertdialog"]'));
    expect(textarea().value).toBe(latest.text);
    expect(focus).toHaveBeenCalled();
  });

  it("retries a failed read and keeps unsaved edits across disconnects and failed writes", async () => {
    let readable = false, writable = false;
    const calls = mockHttp({
      ["GET " + preferences]: () => readable ? prefs : Response.json({ error: "无权读取" }, { status: 403 }),
      ["PUT " + preferences]: () => writable ? { revision: 6, text: "新草稿" } : Response.json({ error: "写入失败" }, { status: 500 }),
    });
    const render = (connected: boolean) => mount(<BuiltinMemorySection connected={connected} initialState={memoryOff} />);
    await render(true);
    await click("编辑用户全局偏好");
    expect(textarea()).toBeNull();
    expect(q('[role="dialog"]').textContent).toContain("无权读取");
    readable = true;
    await click("重新加载");
    await writeNote("新草稿");
    await render(false);
    expect(named("保存").hasAttribute("disabled")).toBe(true);
    await render(true);
    expect(textarea().value).toBe("新草稿");
    await click("保存");
    expect(q('[role="dialog"]').textContent).toContain("写入失败");
    expect(textarea().value).toBe("新草稿");
    writable = true;
    await click("保存");
    expect(calls.map(call => call.method)).toEqual(["GET", "GET", "PUT", "PUT"]);
    expect(q('[role="dialog"]')).toBeNull();
  });
});

it("clears memories only after confirmation and refreshes agent revisions", async () => {
  const calls = mockHttp({ "POST /api/builtin-memory/clear": { ...memoryOff, revision: 2, clearTargetEpoch: 3 } });
  const reload = vi.fn();
  await mount(
    <CollaborationContext.Provider value={{ agents: [agent],
      available: true, editAgent: vi.fn(), editTopic: vi.fn(), openTopic: vi.fn(), reload }}>
      <BuiltinMemorySection initialState={memoryOff} />
    </CollaborationContext.Provider>,
  );
  await click("清除记忆");
  expect(calls).toHaveLength(0);
  expect(q('[role="alertdialog"]').textContent).toContain("所有 Agent");
  await click("清除记忆", "button", q('[role="alertdialog"]'));
  expect(calls[0].body).toMatchObject({ confirm: true, expectedEpoch: 2, operationId: expect.any(String) });
  expect(reload).toHaveBeenCalledOnce();
});

describe("Third-party Agent settings", () => {
  const bot: P.PersonalBridgeAccountView = {
    accountId: "dots", agentKind: "dots", label: "Tron", displayName: "Tron", enabled: true,
    hasToken: true, hasWebhook: false, privacyTier: "public_safe", connected: true, unreadCount: 0,
    createdAt: 1, updatedAt: 1,
  };
  const ingress = { mode: "official_relay", connected: true };
  async function openManagement() {
    const { PersonalBotsModule } = await import("../personal-bots/personal-bots-settings");
    const { usePersonalBots } = await import("../personal-bots/use-personal-bots");
    const calls = mockHttp({
      "GET /api/remote-agents/bots": { bots: [bot], ingress },
      "PATCH /api/remote-agents/bots/dots": { ...bot, enabled: false },
      "POST /api/remote-agents/bots/connect": { bot, guide: { accountId: bot.accountId, agentKind: bot.agentKind }, ingress },
      "GET /api/avatars/catalog": {},
    });
    function Management() {
      return <PersonalBotsModule connected controller={usePersonalBots(true)} settings={makeSettings()} />;
    }
    await mount(<Management />);
    return calls;
  }

  it("links through the existing service using the chosen catalog avatar", async () => {
    const calls = await openManagement();
    await click("连接");
    await click("更换头像");
    await click("复古掌机");
    await click("确定");
    await click("添加并连接");
    expect(calls.filter((c) => c.method === "POST").map((c) => c.body)).toEqual([{
      agentKind: "dots", displayName: "GPT Dots 2", enableOfficialRelay: false, avatarUrl: "icon:avatar-gameboy-bot",
    }]);
  });

  it("opens real management actions and stages toggles until saving", async () => {
    const calls = await openManagement();
    await click("管理 Tron");
    for (const name of ["编辑", "连接信息", "移除"]) expect(find(name, '[role="menuitem"]')).toBeDefined();
    await click("编辑", '[role="menuitem"]');
    await dom.toggleSwitch("启用 Agent");
    expect(calls.map((c) => c.method)).toEqual(["GET"]);
    await click("保存");
    expect(calls.filter((c) => c.method === "PATCH").map((c) => c.body)).toEqual([{ enabled: false }]);
  });
});

describe("Kulo SOUL.md tab", () => {
  it("keeps the SOUL.md backup separate from the current draft and rolls it back only after review", async () => {
    const version = { directoryRevision: 3, sha256: "abc" };
    const backupId = "SOUL.md.20260101.bak";
    const calls = mockHttp({
      "GET /api/providers": { providers: [] },
      "GET /api/assistant/background-model": { backgroundModel: { mode: "off", revision: 1, running: false } },
      "GET /api/soul?lang=zh-CN": {
        file: "SOUL.md", content: "current", exists: true, configured: true, version, lastBackup: { backupId },
      },
      "GET /api/personality": { soulProposal: null },
      ["GET /api/soul/backup?file=SOUL.md&backupId=" + backupId]: { content: "previous", previouslyMissing: false },
      "POST /api/soul/rollback": { file: "SOUL.md" },
    });
    await openEditor("kulo", { settings: makeSettings() });
    await click("SOUL.md", '[role="tab"]');
    await writeNote("unsaved draft");
    expect(named("恢复备份").hasAttribute("disabled")).toBe(true);
    await writeNote("current");
    await click("恢复备份");
    expect(document.body.textContent).toContain("previous");
    expect(calls.some(c => c.method === "POST")).toBe(false);
    await click("确认恢复");
    expect(calls.filter(c => c.method === "POST")).toMatchObject([{
      key: "POST /api/soul/rollback", body: { file: "SOUL.md", backupId, expected: version, dualSignConfirmed: true, commandId: expect.any(String) },
    }]);
  });

  it("loads default SOUL.md, supports restore default, unified save, and AI proposal review/dismiss", async () => {
    const initialSoul = "# SOUL.md\n\nCustom soul line.\n";
    const defaultSoul = "# SOUL.md\n\n_You're not a chatbot. You're becoming someone._\n";
    const proposal = {
      id: "prop-1",
      content: "# SOUL.md\n\nProposed soul line.\n",
      summary: "Sharper voice",
      expected: { directoryRevision: 1, sha256: "abc" },
    };
    const calls = mockHttp({
      "GET /api/providers": { providers: [] },
      "GET /api/assistant/background-model": { backgroundModel: { mode: "off", revision: 1, running: false } },
      "GET /api/soul?lang=zh-CN": {
        file: "SOUL.md", content: initialSoul, exists: true, configured: true,
        version: { directoryRevision: 1, sha256: "abc" }, lastBackup: null,
      },
      "GET /api/soul/preset?lang=zh-CN": { content: defaultSoul },
      "GET /api/personality": { revision: 2, settings: { recentWorkEnabled: true }, soulProposal: proposal },
      "POST /api/soul/save": {
        file: "SOUL.md", version: { directoryRevision: 1, sha256: "def" }, backupId: "b1", unchanged: false,
        metadata: { operation: "save", summary: "Update SOUL.md", savedAt: new Date().toISOString(), restoredMissing: false },
      },
      "POST /api/soul/dismiss": { revision: 3, settings: { recentWorkEnabled: true }, soulProposal: null },
    });
    const close = await openEditor("kulo", { settings: makeSettings() });
    expect(qa('[role="tab"]').map(el => el.textContent?.trim())).toEqual(["基本信息", "SOUL.md", "AGENT.md", "MEMORY.md"]);
    await click("SOUL.md", '[role="tab"]');
    expect(textarea().value).toBe(initialSoul);
    expect(document.body.textContent).toContain("Kulo 提出了 SOUL.md 修改");

    // Dismiss proposal
    await click("忽略");
    expect(calls.some(c => c.key === "POST /api/soul/dismiss")).toBe(true);

    // Restore default marks dirty and enables unified Save without calling save yet
    await click("恢复默认");
    expect(textarea().value).toBe(defaultSoul);
    expect(named("保存").hasAttribute("disabled")).toBe(false);

    // Unified save writes SOUL.md via /api/soul/save without touching agent record when agent fields are clean
    await click("保存");
    const saveCall = calls.find(c => c.key === "POST /api/soul/save");
    expect(saveCall?.body).toMatchObject({
      file: "SOUL.md",
      content: defaultSoul,
      expected: { directoryRevision: 1, sha256: "abc" },
      dualSignConfirmed: true,
    });
    expect(calls.some(c => c.key === "POST /api/collaboration/agents")).toBe(false);
    expect(close).toHaveBeenCalledOnce();
  });
});
