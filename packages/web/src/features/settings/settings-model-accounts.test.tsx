import type { KuloSettingsView } from "@kulo/protocol";
import { act } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDomHarness, type MockHttpReply } from "../../../test/helpers/dom-harness";
import { makeProvider, makeProviderModel, makeSettings } from "../../../test/helpers/fixtures";

const dom = createDomHarness();
const { click, field, fill, mockHttp, mount, named } = dom;
let ModelsModule: typeof import("./models-module").ModelsModule;
let providerCatalog: typeof import("../../kulo-api").providerCatalog;
let scope = 0;
beforeAll(async () => {
  await dom.setup();
  vi.stubGlobal("InputEvent", window.InputEvent ?? Event);
  vi.stubGlobal("FocusEvent", window.FocusEvent ?? Event);
  ({ ModelsModule } = await import("./models-module"));
  ({ providerCatalog } = await import("../../kulo-api"));
});
afterEach(async () => { await dom.cleanup(); vi.restoreAllMocks(); });
afterAll(() => dom.teardown());

const a = makeProvider({ id: "openai-codex", name: "OpenAI Codex", authType: "oauth", modelCatalogSource: "remote" });
const b = { ...a, id: "oauth-openai-codex-000000000000000000000002", oauthProviderId: a.id, name: "工作" };
const bg = "/api/assistant/background-model";
const off = { backgroundModel: { mode: "off", running: false, revision: 2 } };
const active = { backgroundModel: { mode: "kulo-provider", running: true, providerId: b.id, modelId: "gpt-4.1", revision: 1 } };
const session = { session: { sessionId: "s", providerId: b.id, status: "completed", infoMessages: [] } };
const model = {
  ...makeSettings().blocks.model.value, gatewayDisabled: true, defaultProvider: a.id,
  subscriptionModels: { [a.id]: [{ id: "gpt-4.1" }], [b.id]: [{ id: "gpt-4.1" }] },
};
type ModelValue = KuloSettingsView["blocks"]["model"]["value"];
async function show(routes: Record<string, MockHttpReply> = {}, intent?: "add-api" | "add-oauth", value: ModelValue = model) {
  providerCatalog.setScope(String(++scope));
  const calls = mockHttp({
    "GET /api/providers": { providers: [a, b] },
    [`GET ${bg}`]: off,
    "POST /api/settings/model": (body?: { value?: ModelValue }) => ({
      settings: makeSettings({ blocks: { model: { value: body?.value } } }),
    }),
    ...routes,
  });
  const updated = vi.fn();
  await mount(<ModelsModule settings={makeSettings({ blocks: { model: { value } } })} onSettingsUpdated={updated}
    entryIntent={intent ? { id: intent, module: "models", intent } : undefined} />);
  return { writes: () => calls.filter((call) => call.method !== "GET").map(({ key, body }) => [key, body]), updated };
}

describe("model connection accounts", () => {
  it("adds the same subscription type again, naming it independently and pinning the first selection to the returned ID", async () => {
    let loggedIn = false;
    const { writes, updated } = await show({
      "GET /api/providers": () => ({ providers: loggedIn ? [a, b] : [a] }),
      [`POST /api/providers/${a.id}/oauth/start`]: () => { loggedIn = true; return session; },
    }, "add-oauth", { ...model, defaultProvider: "", defaultModel: "", subscriptionModels: {} });
    expect(field("名称").value).toBe("OpenAI Codex 2");
    await fill("名称", " openAI codex ");
    expect(named("开始授权").hasAttribute("disabled")).toBe(true);
    await fill("名称", " 工作 ");
    await click("开始授权");
    expect(writes()).toEqual([
      [`POST /api/providers/${a.id}/oauth/start`, { create: true, name: b.name }],
      ["POST /api/settings/model", expect.objectContaining({ value: expect.objectContaining({ defaultProvider: b.id, defaultModel: "gpt-4.1" }) })],
    ]);
    expect(updated).toHaveBeenCalledOnce();
    expect(document.body.textContent).toContain("授权登录成功");
  });

  it.each(["cancel", "poll", "retry", "dismiss", "unsigned"])("reconciles a pending OAuth close without auto-selecting a model (%s)", async mode => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const start = `POST /api/providers/${a.id}/oauth/start`;
    const cancel = "POST /api/providers/oauth/s/cancel";
    const pending = { session: { ...session.session, status: "pending" } };
    let authorized = false, failOnce = mode === "retry";
    const list = vi.fn(() => ({ providers: authorized ? [a, b] : [a] }));
    let release!: () => void;
    const delayed = new Promise<void>(resolve => { release = resolve; });
    const { writes, updated } = await show({
      "GET /api/providers": list,
      [start]: pending,
      "GET /api/providers/oauth/s": () => authorized ? session : pending,
      [cancel]: async () => {
        if (mode === "unsigned") return { session: { ...session.session, status: "cancelled" } };
        if (mode === "dismiss") authorized = true;
        if (failOnce || mode === "dismiss") {
          failOnce = false;
          return Response.json({ error: "取消失败，请重试" }, { status: 503 });
        }
        authorized = true;
        if (mode === "poll") await delayed;
        return session;
      },
    }, "add-oauth", { ...model, defaultProvider: "", defaultModel: "", subscriptionModels: {} });
    await fill("名称", b.name);
    await click("开始授权");
    const close = () => click("取消", '[role="dialog"] button');
    await close();
    if (mode === "retry") {
      expect(document.body.textContent).toContain("取消失败，请重试");
      await close();
    }
    if (mode === "dismiss") {
      expect(document.body.textContent).toContain("取消失败，请重试");
      await click("关闭", '[role="dialog"] button');
      expect(dom.q('[role="dialog"]')).toBeNull();
    }
    if (mode === "poll") {
      await act(async () => { await vi.advanceTimersByTimeAsync(950); });
      await act(async () => { release(); });
    }
    expect(writes().map(([key]) => key)).toEqual(mode === "retry" ? [start, cancel, cancel] : [start, cancel]);
    expect(updated).not.toHaveBeenCalled();
    expect(list).toHaveBeenCalledTimes(mode === "unsigned" ? 1 : 2);
    expect(Boolean(dom.find("编辑工作", "button"))).toBe(mode !== "unsigned");
  });

  it("renames only the selected subscription without rewriting the other model settings", async () => {
    const path = `POST /api/providers/${b.id}/rename`;
    const { writes } = await show({ [path]: { ok: true, provider: { ...b, name: "办公" } } });
    await click("编辑工作");
    expect(field("名称").value).toBe(b.name);
    await fill("名称", a.name);
    await click("保存");
    expect(document.body.textContent).toContain("该名称已被使用");
    await fill("名称", " 办公 ");
    await click("保存");
    expect(writes()).toEqual([[path, { name: "办公" }]]);
    expect(named("编辑办公")).toBeDefined();
    expect(named("编辑OpenAI Codex")).toBeDefined();
  });

  it("shows oauthAccountLabel in the subscription table subtitle for default, renamed, and missing accounts", async () => {
    const alice = { ...a, oauthAccountLabel: "alice@example.com" };
    const bob = { ...b, oauthAccountLabel: "bob@example.com" };
    const plain = { ...b, id: "oauth-openai-codex-000000000000000000000003", name: "备用" };
    await show({ "GET /api/providers": { providers: [alice, bob, plain] } });
    const table = dom.q('[aria-label="订阅接入"]');
    const rowSubs = dom.qa(".kulo-settings-table-stack", table).map((el) => [
      el.querySelector(".kulo-item-title")?.textContent,
      el.querySelector(".kulo-item-description")?.textContent,
    ]);
    expect(rowSubs).toEqual([
      ["OpenAI Codex", "alice@example.com"],
      ["工作", "OpenAI Codex · bob@example.com"],
      ["备用", "OpenAI Codex"],
    ]);
  });

  it("lets an empty legacy Hub subscription be named, then offers a manually added model to the Agent selector", async () => {
    const empty = { ...b, name: "新订阅", models: [], modelCatalogSource: "preset", supportsModelDiscovery: false };
    const rename = `POST /api/providers/${b.id}/rename`;
    const { writes, updated } = await show({
      "GET /api/providers": () => ({ providers: [a, empty] }),
      [rename]: () => { empty.name = "备用"; return { ok: true, provider: empty }; },
    }, undefined, { ...model, subscriptionModels: { [a.id]: [{ id: "gpt-4.1" }] } });
    await click("编辑新订阅");
    expect(document.body.textContent).toContain("暂未添加模型");
    expect(document.body.textContent).not.toContain("获取列表");
    await fill("名称", "备用");
    await click("保存");
    expect(writes()).toEqual([[rename, { name: "备用" }]]);
    await click("编辑备用");
    const input = named("手动添加模型名称", "input");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "gpt-4.1");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("添加");
    await click("保存");
    const saved: KuloSettingsView = updated.mock.calls[0]![0];
    const value = saved.blocks.model.value;
    expect(value.defaultProvider).toBe(a.id);
    expect(value.subscriptionModels?.[b.id]).toMatchObject([{ id: "gpt-4.1" }]);
    const { buildProviderModelGroups } = await import("./settings-helpers");
    const { chatModelPicker } = await import("./main-brain-provider-options");
    const groups = buildProviderModelGroups(value, providerCatalog.getSnapshot().providers);
    expect(groups.find((g) => g.providerId === b.id)).toMatchObject({ label: "备用", models: [{ id: "gpt-4.1" }] });
    expect(chatModelPicker(value, groups, {}, []).changeProvider(b.id)).toMatchObject({ defaultProvider: b.id, defaultModel: "gpt-4.1" });
  });

  it("shows legacy Hub presets after the first login but waits for a user selection before setting a default", async () => {
    let loggedIn = false;
    const account = { ...b, modelCatalogSource: "preset", supportsModelDiscovery: false, configuredModels: [] };
    const start = `POST /api/providers/${a.id}/oauth/start`;
    const { writes, updated } = await show({
      "GET /api/providers": () => ({ providers: loggedIn ? [account] : [] }),
      [start]: () => { loggedIn = true; return session; },
    }, "add-oauth", { ...model, defaultProvider: "", defaultModel: "", subscriptionModels: {} });
    await fill("名称", b.name);
    await click("开始授权");
    await click("关闭", '[role="dialog"] button');
    expect(document.body.textContent).toContain("1 个预置模型");
    expect(writes().map(([key]) => key)).toEqual([start]);
    expect(updated).not.toHaveBeenCalled();
    await click("编辑工作");
    expect(document.body.textContent).toContain("暂未添加模型");
    await click("gpt-4.1", '[role="option"]');
    await click("保存");
    expect(writes().map(([key]) => key)).toEqual([start, "POST /api/settings/model"]);
    expect(updated.mock.calls[0]![0].blocks.model.value).toMatchObject({
      defaultProvider: b.id, defaultModel: "gpt-4.1", subscriptionModels: { [b.id]: [{ id: "gpt-4.1" }] },
    });
  });

  it.each([false, true])("selects and saves a legacy Hub preset without refreshing (compact %s)", async compact => {
    const media = window.matchMedia.bind(window);
    vi.spyOn(window, "matchMedia").mockImplementation(query => ({
      ...media(query), matches: compact && query === "(max-width: 767px)",
    }));
    const choice = makeProviderModel({ id: "gpt-5.6-luna", name: "Luna", contextWindow: 272_000 });
    const account = { ...b, models: [...b.models, choice, makeProviderModel({ id: "image-only", purpose: "image" })],
      modelCatalogSource: "preset", supportsModelDiscovery: false, configuredModels: [] };
    const { writes, updated } = await show({
      "GET /api/providers": { providers: [a, account] },
    }, undefined, { ...model, subscriptionModels: { [a.id]: model.subscriptionModels[a.id] } });
    await click("编辑工作");
    if (compact) expect(dom.q('[role="tab"][aria-selected="true"]').textContent).toBe("模型目录");
    const catalog = named("预置模型列表", '[role="listbox"]');
    expect(dom.qa('[role="option"]', catalog).map(el => el.textContent)).toEqual(["gpt-4.1", choice.id]);
    expect(dom.find("获取列表", "button")).toBeUndefined();
    expect(writes()).toEqual([]);
    await click(choice.id, '[role="option"]', catalog);
    if (compact) await click("已添加 1", '[role="tab"]');
    expect(named(`移除 ${choice.id}`)).toBeDefined();
    expect(named("手动添加模型名称", "input")).toBeDefined();
    await click("保存");
    expect(writes().map(([key]) => key)).toEqual(["POST /api/settings/model"]);
    const saved: KuloSettingsView = updated.mock.calls[0]![0];
    expect(saved.blocks.model.value.subscriptionModels).toMatchObject({
      [a.id]: model.subscriptionModels[a.id], [b.id]: [{ id: choice.id, contextWindow: choice.contextWindow }],
    });
    expect(saved.blocks.model.value.defaultProvider).toBe(a.id);
  });

  it.each([["openai", false], ["openai-codex", true]] as const)("loads and saves the %s account's live catalog on open (retry %s)", async (vendor, retry) => {
    const account = { ...b, id: `oauth-${vendor}-000000000000000000000002`, oauthProviderId: vendor,
      supportsModelDiscovery: true, modelCatalogSource: "configured", models: [], configuredModels: [] };
    const refresh = `POST /api/providers/${account.id}/refresh`;
    const candidate = makeProviderModel({ id: "upstream-only", name: "Upstream", contextWindow: 272_000 });
    let failOnce = retry;
    const { writes, updated } = await show({
      "GET /api/providers": { providers: [a, account] },
      [refresh]: () => {
        if (failOnce) {
          failOnce = false;
          return Response.json({ error: "模型目录暂不可用" }, { status: 503 });
        }
        return { provider: { ...account, modelCatalogSource: "remote", models: [candidate] } };
      },
    }, undefined, { ...model, subscriptionModels: { [a.id]: model.subscriptionModels[a.id] } });
    expect(document.body.textContent).toContain("获取失败");
    await click("编辑工作");
    expect(writes().map(([key]) => key)).toEqual([refresh]);
    if (retry) {
      expect(document.body.textContent).toContain("模型目录暂不可用");
      expect(dom.find("gpt-4.1", '[role="option"]')).toBeUndefined();
      await click("获取列表");
    }
    expect(document.body.textContent).not.toContain("模型目录暂不可用");
    await click(candidate.id, '[role="option"]');
    await click("保存");
    expect(writes().map(([key]) => key)).toEqual([refresh, ...(retry ? [refresh] : []), "POST /api/settings/model"]);
    expect(updated.mock.calls[0]![0].blocks.model.value).toMatchObject({
      defaultProvider: a.id, subscriptionModels: { [account.id]: [{ id: candidate.id, contextWindow: candidate.contextWindow }] },
    });
  });

  it("cancels a pending catalog request on close and never refreshes a signed-out account", async () => {
    let signal: AbortSignal | undefined;
    const refresh = `POST /api/providers/${b.id}/refresh`;
    const { writes } = await show({
      "GET /api/providers": { providers: [
        { ...b, supportsModelDiscovery: true, modelCatalogSource: "configured", models: [] },
        { ...a, authenticated: false, supportsModelDiscovery: true },
      ] },
      [refresh]: (_body: unknown, init: RequestInit) => new Promise((_resolve, reject) => {
        signal = init.signal!;
        signal.addEventListener("abort", () => reject(signal!.reason), { once: true });
      }),
    }, undefined, { ...model, subscriptionModels: {} });
    await click("编辑工作");
    expect(signal?.aborted).toBe(false);
    expect(named("获取中").hasAttribute("disabled")).toBe(true);
    await click("取消", '[role="dialog"] button');
    expect(signal?.aborted).toBe(true);
    await click("编辑OpenAI Codex");
    expect(dom.find("获取列表", "button")).toBeUndefined();
    expect(writes().map(([key]) => key)).toEqual([refresh]);
  });

  it("opens the last remote catalog and lets the user refresh it for that account", async () => {
    const account = { ...b, supportsModelDiscovery: true, configuredModels: [] };
    const refresh = `POST /api/providers/${account.id}/refresh`;
    const { writes } = await show({
      "GET /api/providers": { providers: [account] },
      [refresh]: { provider: { ...account, models: [makeProviderModel({ id: "refreshed" })] } },
    }, undefined, { ...model, subscriptionModels: {} });
    await click("编辑工作");
    expect(named("gpt-4.1", '[role="option"]')).toBeDefined();
    expect(writes()).toEqual([]);
    await click("获取列表");
    expect(writes().map(([key]) => key)).toEqual([refresh]);
    expect(named("refreshed", '[role="option"]')).toBeDefined();
    expect(dom.find("gpt-4.1", '[role="option"]')).toBeUndefined();
  });

  it.each([true, false])("opens the right compact pane for an empty remote or legacy catalog (discovery %s)", async (supportsModelDiscovery) => {
    const media = window.matchMedia.bind(window);
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
      ...media(query), matches: query === "(max-width: 767px)",
    }));
    const { writes } = await show({
      "GET /api/providers": { providers: [{ ...b, models: [], supportsModelDiscovery, modelCatalogSource: supportsModelDiscovery ? "remote" : "preset" }] },
    }, undefined, { ...model, subscriptionModels: {} });
    await click("编辑工作");
    expect(dom.q('[role="tab"][aria-selected="true"]').textContent).toContain(supportsModelDiscovery ? "模型目录" : "已添加");
    if (supportsModelDiscovery) expect(document.body.textContent).toContain("远端未返回可用模型");
    else expect(named("手动添加模型名称", "input")).toBeDefined();
    expect(writes()).toEqual([]);
  });

  it("reauthorizes an expired account without creating another connection or changing the main selection", async () => {
    const path = `POST /api/providers/${b.id}/oauth/start`;
    const { writes } = await show({
      "GET /api/providers": { providers: [a, { ...b, authenticated: false }] }, [path]: session,
    }, undefined, { ...model, defaultProvider: "", defaultModel: "" });
    await click("重新授权工作");
    expect(field("名称").disabled).toBe(true);
    expect(field("名称").value).toBe(b.name);
    await click("开始授权");
    expect(writes()).toEqual([[path, {}]]);
  });

  it("removes only the selected subscription and turns off its background model", async () => {
    const path = `DELETE /api/providers/${b.id}/auth`;
    const { writes } = await show({
      [`GET ${bg}`]: active, [`POST ${bg}`]: off, [path]: { ok: true, provider: null },
    });
    await click("删除工作");
    expect(document.body.textContent).toContain("需要为潜意识模型重新选择连接");
    await click("确认删除");
    expect(writes()).toEqual([
      ["POST /api/settings/model", expect.objectContaining({ value: expect.objectContaining({
        defaultProvider: a.id, subscriptionModels: { [a.id]: model.subscriptionModels[a.id] },
      }) })],
      [`POST ${bg}`, { mode: "off", onlyIfProviderId: b.id, expectedRevision: active.backgroundModel.revision }], [path, undefined],
    ]);
  });

  it("rechecks the background account before removal when another device changed it", async () => {
    const check = vi.fn(() => ({ backgroundModel: { ...active.backgroundModel, providerId: a.id } }));
    const path = `DELETE /api/providers/${b.id}/auth`;
    const { writes } = await show({
      [`GET ${bg}`]: check, [path]: { ok: true, provider: null },
    });
    expect(check).not.toHaveBeenCalled();
    await click("删除工作");
    expect(check).toHaveBeenCalledOnce();
    expect(document.body.textContent).not.toContain("需要为潜意识模型重新选择连接");
    await click("确认删除");
    expect(writes().map(([key]) => key)).toEqual(["POST /api/settings/model", path]);
  });

  it("keeps the login and the running background connection when another device changed the model configuration", async () => {
    const { writes } = await show({
      [`GET ${bg}`]: active,
      "POST /api/settings/model": () => Response.json({ error: "conflict" }, { status: 409 }),
    });
    await click("删除工作");
    await click("确认删除");
    expect(writes().map(([key]) => key)).toEqual(["POST /api/settings/model"]);
    expect(document.body.textContent).toContain("配置已被其他会话修改");
    expect(named("编辑工作")).toBeTruthy();
  });

  it("only checks legacy usage when deleting a provider, and blocks removal if that check fails", async () => {
    const check = vi.fn(() => Response.json({ error: "检查失败" }, { status: 503 }));
    const { writes } = await show({ [`GET ${bg}`]: check });
    expect(check).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain("后台模型");
    await click("删除工作");
    expect(check).toHaveBeenCalledOnce();
    expect(named("确认删除").hasAttribute("disabled")).toBe(true);
    expect(document.body.textContent).toContain("检查失败");
    expect(writes()).toEqual([]);
  });

  it("keeps first-time setup in the assistant card and hides the global selector once configured", async () => {
    const { ModelConfigurationCard } = await import("./model-configuration-card");
    mockHttp({ "GET /api/settings/model-configuration?clientId=setup": {
      providers: [], draft: {
        id: "draft", clientId: "setup", revision: 1, settingsRevision: 1, existingProvider: false,
        selectedModelIds: ["gpt-4.1"], candidates: [], verifications: [], hasCredential: false, updatedAt: 1,
        provider: { id: "api-one", name: "One", api: "openai-responses", baseUrl: "https://api.example.com", models: [{ id: "gpt-4.1" }] },
      },
    } });
    await mount(<ModelConfigurationCard clientId="setup" connected hasDefaultModel={false} />);
    expect(document.body.textContent).toContain("默认模型");
    await mount(<ModelConfigurationCard clientId="setup" connected hasDefaultModel />);
    expect(document.body.textContent).not.toContain("默认模型");
    expect(document.body.textContent).toContain("gpt-4.1");
  });

  it("allows a custom connection name on API presets and preserves a configured account", async () => {
    const { writes } = await show({}, "add-api");
    await fill("名称", " API 工作 ");
    await click("保存");
    expect(writes()).toEqual([
      ["POST /api/settings/model", expect.objectContaining({ value: expect.objectContaining({
        defaultProvider: a.id, customProviders: [expect.objectContaining({ name: "API 工作", id: expect.stringMatching(/^api-/) })],
      }) })],
    ]);
  });

  it("does not reuse a deleted API connection when the same name and preset are added again", async () => {
    const create = async () => {
      const { updated } = await show({}, "add-api");
      await fill("名称", "OpenAI · 工作");
      await click("保存");
      const saved = updated.mock.calls[0]![0] as KuloSettingsView;
      return saved.blocks.model.value.customProviders![0]!.id;
    };
    const first = await create();
    await dom.unmount();
    const second = await create();
    expect(first).toMatch(/^api-[a-z0-9-]{1,44}$/);
    expect(second).not.toBe(first);
  });

  it("guards OAuth prompt form against IME composition Enter and blank/whitespace submit", async () => {
    const start = `POST /api/providers/${a.id}/oauth/start`;
    const respond = "POST /api/providers/oauth/s-prompt/respond";
    const promptSession = {
      session: {
        sessionId: "s-prompt", providerId: b.id, status: "pending" as const, infoMessages: [],
        prompt: { id: "p1", type: "manual_code" as const, message: "授权码", placeholder: "粘贴授权码" },
      },
    };
    const { writes } = await show({
      "GET /api/providers": { providers: [a] },
      [start]: promptSession,
      "GET /api/providers/oauth/s-prompt": promptSession,
      [respond]: session,
    }, "add-oauth", { ...model, defaultProvider: "", defaultModel: "", subscriptionModels: {} });
    await fill("名称", b.name);
    await click("开始授权");

    const form = dom.q<HTMLFormElement>('[role="dialog"] form')!;
    const input = dom.q<HTMLInputElement>('[role="dialog"] form input')!;
    expect(form).not.toBeNull();
    const setPrompt = async (value: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };

    // Blank and whitespace-only form submits must not post to /respond
    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    await setPrompt("   ");
    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(writes().filter(([k]) => k === respond)).toEqual([]);

    // Enter during IME composition (isComposing or keyCode 229) must preventDefault, non-composing Enter is not prevented
    await setPrompt("code-123");
    dom.expectImeEnterGuard(input);
    expect(writes().filter(([k]) => k === respond)).toEqual([]);

    // Normal submit with non-blank value succeeds
    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(writes().filter(([k]) => k === respond)).toEqual([[respond, { promptId: "p1", value: "code-123" }]]);
  });
});
