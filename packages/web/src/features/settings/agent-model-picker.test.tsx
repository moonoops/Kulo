import { act, useState } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import type * as P from "@kulo/protocol";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { makeEnvNode, makeSettings, makeTopic } from "../../../test/helpers/fixtures";
import { deferred } from "../../../test/helpers/react-harness";
import { CollaborationContext } from "../collaboration/context";

const dom = createDomHarness();
const { click, mockHttp, mount, named, q, qa, press, fill } = dom;
let AgentEditor: typeof import("./agent-editor").AgentEditor;
beforeAll(async () => {
  await dom.setup();
  vi.stubGlobal("Image", window.Image);
  ({ AgentEditor } = await import("./agent-editor"));
});
afterEach(async () => { await dom.cleanup(); vi.restoreAllMocks(); });
afterAll(() => dom.teardown());

const desktop = makeEnvNode({ name: "Studio" });
const laptop = makeEnvNode({ name: "MacBook", id: "book" });
const offline = makeEnvNode({ name: "Mini", id: "mini", online: false });
const client = (envId: string, extra: Partial<P.ExternalClientConnection> = {}): P.ExternalClientConnection => ({
  id: "opencode:" + envId, kind: "opencode", envId, verifiedAt: 1, updatedAt: 1,
  models: [{ id: "same", name: "Shared model", efforts: ["low", "high"] }, { id: "fast", name: "Fast" }], ...extra,
});
const result = (connected: P.ExternalClientConnection) => ({
  clientId: connected.id, kind: connected.kind, label: "OpenCode", envId: connected.envId,
  enabled: true, verificationLevel: "roundtrip", modelsCount: 2,
  settings: makeSettings({ globalRevision: 2, externalClients: { [connected.id]: connected } }),
});
const member: P.WorkspaceAgent = { id: "writer", name: "Writer", topicId: "topic", revision: 1, instructions: "", memory: "" };
const save = "POST /api/collaboration/agents";
const scan = "POST /api/external-clients/scan";
const connect = "POST /api/external-clients/connect";
const discovered = (envId: string, extra: Partial<P.ExternalAgentScanCandidate> = {}): P.ExternalAgentScanCandidate => ({
  kind: "opencode", envId, envName: envId, status: "supported", installed: true, online: true,
  label: "OpenCode", alreadyConnected: false, ...extra,
});
const catalog = (envId: string) => ({ devices: [desktop, laptop], scannedAt: 1, candidates: [
  discovered(envId), discovered(envId, { kind: "claude-code", label: "Claude Code", authenticated: false }),
  discovered(envId, { kind: "grok", label: "Grok Build" }), discovered(envId, { kind: "codex", label: "Codex", canChat: false }),
] });
async function open(routes: Record<string, unknown> = {}, initial = makeSettings(), agent = member, second = laptop) {
  const calls = mockHttp({ "GET /api/providers": { providers: [] }, "GET /api/devices": { currentDeviceId: "local" },
    "GET /api/assistant/background-model": { backgroundModel: { mode: "off", revision: 1, running: false } },
    "GET /api/soul?lang=zh-CN": { file: "SOUL.md", content: "# SOUL.md", exists: false, configured: true, version: "preset" },
    "GET /api/personality": { revision: 1, settings: { recentWorkEnabled: true }, soulProposal: null },
    [scan]: ({ envId }: { envId: string }) => catalog(envId), [save]: member, ...routes });
  const onClose = vi.fn(), changed = vi.fn();
  function Editor() {
    const [settings, update] = useState(initial);
    return <CollaborationContext.Provider value={{ agents: [agent], available: true, editAgent: vi.fn(), editTopic: vi.fn(), openTopic: vi.fn(), reload: vi.fn() }}>
      <AgentEditor id={agent.id} connected settings={settings} envs={[desktop, second, offline, makeEnvNode({ id: "phone", name: "Phone", executionKind: "native-device" })]}
        onSettingsUpdated={next => { update(next); changed(next); }} onClose={onClose} />
    </CollaborationContext.Provider>;
  }
  await mount(<Editor />);
  expect(calls.some(c => c.key === scan)).toBe(false);
  await click(agent.id === "kulo" ? "选择主模型" : "选择模型");
  return { calls, onClose, changed };
}
const panel = () => q('[role="dialog"][aria-label="选择模型"]');
async function chooseDevice(label: string) {
  await press(q('button[aria-haspopup="listbox"]', panel()));
  expect(dom.find("Phone", '[role="option"]')).toBeUndefined();
  await click(label, '[role="option"]');
}
const modelNames = () => qa('[role="listbox"][aria-label="模型"] [role="option"]').map(el => el.textContent);

const dsh = client("local", { id: "dsh:local", kind: "dsh", label: "DSH" });
const agy = client("local", { id: "antigravity:local", kind: "antigravity", label: "Antigravity" });
const savedClients = makeSettings({ externalClients: { [dsh.id]: dsh, [agy.id]: agy } });

it("keeps the old Kulo selection visible for recovery but excludes DSH and unrelated scan results from new choices", async () => {
  const { calls } = await open({ "GET /api/settings": savedClients }, savedClients, { ...member, id: "kulo", topicId: "root", name: "Kulo", assistant: {
    defaultModel: "", thinkingLevel: "low", mainBrain: { provider: "acp:dsh", clientId: dsh.id, modelId: "same", thinkingLevel: "low" },
  } });
  expect(calls.find(c => c.key === scan)?.body?.kinds).toEqual(["antigravity", "pi"]);
  expect(document.body.textContent).toContain("请重新选择模型");
  expect(panel().textContent).not.toMatch(/DSH|OpenCode|Claude Code|Codex/);
  expect(panel().textContent).toContain("Antigravity");
  expect(calls.some(c => c.key === save)).toBe(false);
  await click("Shared model", '[role="option"]');
  await click("保存");
  expect(calls.find(c => c.key === save)?.body?.assistant).toMatchObject({ mainBrain: { provider: "acp:antigravity", clientId: agy.id } });
});

it("opens the correct recovery editor without changing the working independent client or unrelated group", async () => {
  const { workspaceComposerSetup } = await import("../collaboration/workspace");
  const { LegacyTopicModel } = await import("../topics/legacy-topic-model");
  const assistant: P.TopicAssistant = { defaultModel: "", thinkingLevel: "low", mainBrain: {
    provider: "acp:dsh", clientId: dsh.id, modelId: "same", thinkingLevel: "low",
  } };
  const team = { agents: [{ ...member, id: "kulo", assistant }, member], editAgent: vi.fn(), editLegacyModel: vi.fn() };
  const root = makeTopic({ id: "root", assistant });
  const classic = makeTopic({ id: "old", assistant });
  const solo = makeTopic({ id: "solo", assistantRevision: 4, collaboration: {
    kind: "item", parentId: "other", members: ["kulo"], legacyAssistant: assistant, revision: 2,
  } });
  workspaceComposerSetup(root, team).onConfigure?.();
  expect(team.editAgent).toHaveBeenCalledWith("kulo");
  workspaceComposerSetup(classic, team).onConfigure?.();
  workspaceComposerSetup(solo, team).onConfigure?.();
  expect(team.editLegacyModel.mock.calls).toEqual([[classic], [solo]]);
  for (const scope of [{ kind: "direct", members: [member.id] }, { kind: "topic", members: ["kulo", member.id] }] as const) {
    expect(workspaceComposerSetup(makeTopic({ id: "member", assistant, collaboration: { ...scope, members: [...scope.members], revision: 1 } }), team)).toEqual({});
  }
  mockHttp({ "GET /api/providers": { providers: [] }, [scan]: catalog("local") });
  const change = vi.fn(), close = vi.fn();
  await mount(<LegacyTopicModel topic={solo} settings={savedClients} envs={[desktop]} connected onSettingsUpdated={vi.fn()}
    onChangeAssistant={change} onClose={close} />);
  expect(named("保存").hasAttribute("disabled")).toBe(true);
  await click("选择模型");
  expect(panel().textContent).not.toMatch(/DSH|OpenCode/);
  await click("Shared model", '[role="option"]');
  expect(change).not.toHaveBeenCalled();
  await click("保存");
  expect(change).toHaveBeenCalledWith("solo", { expectedConversationId: solo.conversationId, expectedAssistantRevision: 4,
    assistant: expect.objectContaining({ mainBrain: expect.objectContaining({ provider: "acp:antigravity", clientId: agy.id }) }) });
  expect(close).toHaveBeenCalledOnce();
});

it("still offers DSH to an independent member", async () => {
  const { calls } = await open({}, savedClients);
  expect(calls.find(c => c.key === scan)?.body?.kinds).toContain("dsh");
  await click("DSH", '[role="row"]');
  await click("Shared model", '[role="option"]');
  await click("保存");
  expect(calls.find(c => c.key === save)?.body?.assistant).toMatchObject({ mainBrain: { provider: "acp:dsh", clientId: dsh.id } });
});

it("binds the selected computer even when device names, client labels and model IDs coincide", async () => {
  const first = client("local"), second = client("book");
  const settings = makeSettings({ externalClients: { [first.id]: first, [second.id]: second } });
  const { calls } = await open({ [scan]: { candidates: [], devices: [] } }, settings, member, { ...laptop, name: desktop.name });
  await chooseDevice("Studio · book");
  await click("Shared model", '[role="option"]');
  await click("保存");
  expect(calls.find(c => c.key === save)?.body?.assistant).toMatchObject({ mainBrain: { clientId: second.id, modelId: "same" } });
  expect(calls.some(c => c.key === connect)).toBe(false);
});

it("discovers a new computer with no existing connection, then connects, searches and saves that exact model", async () => {
  const { calls, changed } = await open({ [connect]: result(client("book")) });
  expect(panel().textContent).toContain("未连接");
  expect(panel().textContent).toContain("未登录");
  expect(panel().textContent).not.toMatch(/Grok Build|Codex/);
  await chooseDevice("MacBook");
  expect(calls.filter(c => c.key === scan).map(c => c.body?.envId)).toEqual(["local", "book"]);
  expect(calls.some(c => c.key === connect)).toBe(false);
  await click("连接 OpenCode");
  expect(calls.find(c => c.key === connect)?.body).toMatchObject({ kind: "opencode", envId: "book", runTest: true });
  expect(changed).toHaveBeenCalledOnce();
  expect(modelNames()).toEqual(["Shared model", "Fast"]);
  expect(named("保存").hasAttribute("disabled")).toBe(true);
  const search = q<HTMLInputElement>('input[type="search"]', panel());
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "SAME");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(modelNames()).toEqual(["Shared model"]);
  await click("Shared model", '[role="option"]');
  expect(calls.some(c => c.key === save)).toBe(false);
  await click("保存");
  expect(calls.filter(c => c.key === save).map(c => c.body?.assistant)).toEqual([expect.objectContaining({
    mainBrain: expect.objectContaining({ clientId: "opencode:book", provider: "acp:opencode", modelId: "same" }),
  })]);
});

it("leaves the draft alone after a failed verification, a retry and closing without choosing a model", async () => {
  const reply = vi.fn().mockImplementationOnce(() => Response.json({ error: "验证失败" }, { status: 403 }))
    .mockReturnValue(result(client("local")));
  const { calls, onClose, changed } = await open({ [connect]: reply });
  await click("连接 OpenCode");
  expect(panel().textContent).toContain("验证失败");
  expect(changed).not.toHaveBeenCalled();
  expect(modelNames()).toEqual([]);
  await click("重试");
  expect(changed).toHaveBeenCalledOnce();
  await click("关闭", "button", panel());
  expect(named("保存").hasAttribute("disabled")).toBe(true);
  expect(document.body.textContent).toContain("未选择");
  expect(onClose).not.toHaveBeenCalled();
  await fill("名称", "Writer 2");
  await click("保存");
  expect(calls.find(c => c.key === save)?.body?.assistant).toBeNull();
});

it("ignores late results, separates instances and refreshes only the selected client", async () => {
  const wait = deferred<unknown>();
  const standard = client("book"), work = client("book", { id: "opencode:book:2", agentRef: "2", label: "Work" });
  const settings = makeSettings({ externalClients: { [standard.id]: standard, [work.id]: work } });
  const refresh = "POST /api/external-clients/opencode%3Abook%3A2/refresh";
  const { calls } = await open({ [scan]: vi.fn().mockReturnValueOnce(wait.promise).mockReturnValue({ devices: [laptop], candidates: [
    discovered("book", { alreadyConnected: true, connectedVerified: true, connectedClientId: standard.id }),
  ] }), [refresh]: { client: work, settings } }, settings);
  await chooseDevice("MacBook");
  await act(async () => wait.resolve(catalog("local")));
  expect(panel().textContent).not.toContain("Claude Code");
  await click("Work", '[role="row"]');
  await click("刷新模型列表");
  expect(calls.filter(c => c.key === refresh)).toHaveLength(1);
  await click("Shared model", '[role="option"]');
  await click("保存");
  expect(calls.find(c => c.key === save)?.body?.assistant).toMatchObject({ mainBrain: { clientId: work.id, modelId: "same" } });
});

it("keeps an offline computer visible, and never treats signing out as an available connection", async () => {
  const { calls } = await open();
  await click("Claude Code", '[role="row"]');
  expect(panel().textContent).toContain("登录");
  expect(dom.find("连接 Claude Code", "button")).toBeUndefined();
  await chooseDevice("Mini · 离线");
  expect(panel().textContent).toContain("设备离线");
  expect(panel().textContent).not.toContain("OpenCode");
  expect(calls.filter(c => c.key === scan)).toHaveLength(1);
  expect(calls.some(c => c.key === connect)).toBe(false);
});

it("shows only the model name in the field and the selected OAuth account when reopened", async () => {
  const { makeProvider, makeProviderModel } = await import("../../../test/helpers/fixtures");
  const { providerCatalog } = await import("../../kulo-api");
  providerCatalog.setScope("oauth-picker-label");
  const oauth = makeProvider({
    id: "openai-codex", name: "OpenAI Codex", builtin: true, authType: "oauth", modelCatalogSource: "remote",
    oauthAccountLabel: "alice@example.com",
    models: [makeProviderModel({ id: "gpt-5.6-codex", name: "GPT-5.6 Codex" })],
  });
  const api = makeProvider({
    id: "api-demo", name: "Demo API", builtin: false, supportsOAuth: false, authType: "api_key", api: "openai-responses",
    models: [makeProviderModel({ id: "demo-chat", name: "Demo Chat" })],
  });
  const withProviders = makeSettings({
    blocks: { model: { value: {
      ...makeSettings().blocks.model.value,
      gatewayDisabled: true,
      customProviders: [{ id: "api-demo", name: "Demo API", api: "openai-responses", baseUrl: "https://api.example.com/v1", models: [{ id: "demo-chat", name: "Demo Chat" }] }],
    } } },
  });
  await open({ "GET /api/providers": { providers: [api, oauth] } }, withProviders);
  const oauthRow = named("OpenAI Codex", '[role="row"]', panel());
  expect(oauthRow.textContent).toContain("OpenAI Codex");
  expect(oauthRow.textContent).toContain("alice@example.com");
  const apiRow = named("Demo API", '[role="row"]', panel());
  expect(apiRow.textContent).toBe("Demo API");
  expect(apiRow.querySelector(".kulo-item-description")).toBeNull();
  await press(oauthRow);
  await click("GPT-5.6 Codex", '[role="option"]', panel());
  const trigger = named("选择模型");
  expect(trigger.textContent).toBe("GPT-5.6 Codex");
  await press(trigger);
  const selected = q('[role="row"][aria-selected="true"]', panel());
  expect(selected.textContent).toContain("OpenAI Codex");
  expect(selected.textContent).toContain("alice@example.com");
  expect(q('[role="option"][aria-selected="true"]', panel()).textContent).toBe("GPT-5.6 Codex");
});
