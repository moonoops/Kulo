import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type * as P from "@kulo/protocol";
import { act } from "react";
import { deferred } from "../../../test/helpers/react-harness";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { makeConnection, makeConnectionWorkspace, makeEnvNode, noop } from "../../../test/helpers/fixtures";

const dom = createDomHarness();
const { click, field, fill, mockHttp, mount, named, q, qa, toggleInput, submitForm } = dom;
let HomeAssistantConfigModal: typeof import("./assistant-awareness-section").HomeAssistantConfigModal;
let ConnectionsModule: typeof import("./connections-module").ConnectionsModule;
let catalogItems: typeof import("./connection-catalog").catalogItems;
beforeAll(async () => {
  await dom.setup();
  ({ HomeAssistantConfigModal } = await import("./assistant-awareness-section"));
  ({ ConnectionsModule } = await import("./connections-module"));
  ({ catalogItems } = await import("./connection-catalog"));
});
afterEach(async () => { await dom.cleanup(); });
afterAll(() => dom.teardown());

const channels = { "GET /api/push/channels/telegram": { channels: [], canManagePushCredentials: true, vaultAvailable: true } };
const candidate = (o: Partial<P.ConnectionCandidate>): P.ConnectionCandidate => ({
  driverId: "lark-cli", id: "work", accountLabel: "Work", deviceId: "pc", deviceName: "Office PC", profile: "main", ready: true, ...o,
});
const office = candidate({}), home = candidate({ id: "home", accountLabel: "Home", deviceId: "mac", deviceName: "MacBook" });
const record = (o: Partial<P.ConnectionRecordView> = {}) => makeConnection({
  id: "c1", kind: "connector", deviceId: "pc", deviceName: "Office PC", name: "飞书", driverId: "lark-cli",
  accountLabel: "Work", revision: 5, status: "verified", ...o,
});
const app = (id: "github" | "figma", name: string): P.ConnectionApplicationView => ({
  id, name, authentication: "token", status: "connected", connectionId: "existing", description: "", actions: [], instructions: [],
});
const preset = (id: string, name: string): P.McpPresetDefinition => ({
  id: `${id}-mcp`, name: `${name} (MCP)`, url: "https://mcp.example.com", transport: "http", authMode: "bearer",
  supportedAuthModes: ["bearer", "oauth"], description: "", category: "engineering",
});
const applications = [app("github", "GitHub"), app("figma", "Figma")];
const presets = [preset("github", "GitHub"), preset("figma", "Figma")];
const prepare = vi.fn(async () => {});
const show = (snapshot: Partial<P.ConnectionWorkspaceSnapshot> = {}, options: Partial<Parameters<typeof ConnectionsModule>[0]> = {}) =>
  mount(<ConnectionsModule connected localEnvId="local" snapshot={makeConnectionWorkspace({ applications, mcpPresets: presets, ...snapshot })}
    loading={false} error={null} onPrepare={prepare} onRefresh={noop} {...options} />);
const switches = (el: ParentNode = document) => qa<HTMLInputElement>('input[role="switch"]', el);
const dialog = () => q('[data-slot="modal-dialog"]');

describe("connection catalog", () => {
  it("merges API, MCP and CLI routes, separates device accounts, and never treats labels as identity", () => {
    const gh = candidate({ id: "github-1", driverId: "gh" });
    const params = { applications, presets, existingConnections: [], connected: true, localHost: true, vaultAvailable: true };
    const { found, services } = catalogItems(params, [office, home, gh], "");
    expect(found.map((c) => c.candidate?.id)).toEqual(["work", "home", "github-1"]);
    expect(found.at(-1)).toMatchObject({ app: { id: "github" }, preset: { id: "github-mcp" } });
    expect(services.filter((s) => s.name.includes("GitHub"))).toHaveLength(0);
    expect(services.filter((s) => s.name.includes("Figma"))).toHaveLength(1);
    expect(catalogItems(params, [], "GitHub").services).toMatchObject([{ app: { id: "github" }, preset: { id: "github-mcp" } }]);
    expect(catalogItems(params, [office, home], "MacBook").found.map((x) => x.key)).toEqual(["home"]);
    expect(catalogItems(params, [{ ...office, ready: false }], "飞书").found[0]?.disabled).toBe(true);
  });

  it("discovers on demand, cancels without writes and binds only the selected account after confirmation", async () => {
    const refresh = vi.fn();
    const requests = mockHttp({ ...channels, "GET /api/connections/discover": { candidates: [office, home] }, "POST /api/connections/bind": { connection: record() } });
    await show({}, { onRefresh: refresh });
    expect(requests.map((r) => r.path)).toEqual(["/api/push/channels/telegram"]);
    expect(document.body.textContent).toContain("尚未添加连接");
    await click("添加连接");
    await click("连接 飞书 · Home · main · MacBook");
    expect(dialog().textContent).toContain("持续同步这个账号的消息和日历");
    expect(switches(dialog())).toHaveLength(1);
    expect(switches(dialog())[0]!.checked).toBeFalsy();
    await click("取消");
    expect(requests.every((r) => r.method === "GET")).toBe(true);
    await click("添加连接");
    await click("连接 飞书 · Work · main · Office PC");
    dom.expectImeEnterGuard(field("备注"));
    await fill("备注", "  采购  ");
    await submitForm("确认连接");
    expect(requests.filter((r) => r.method !== "GET")).toMatchObject([
      { key: "POST /api/connections/bind", body: { candidateId: office.id, remark: "采购", allAgentsAvailable: false } },
    ]);
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("never submits an expired discovery id twice after a permission failure", async () => {
    let scan = 0;
    const requests = mockHttp({ ...channels, "GET /api/connections/discover": () => ({ candidates: [candidate({
      id: `mail-${++scan}`, driverId: "mail", deviceId: "local", deviceName: "Mac", profile: undefined, accountLabel: undefined, ready: false,
    })] }), "POST /api/connections/bind": () => scan === 1 ? Response.json({ error: "unsafe", code: "connection_app_automation_required" }, { status: 409 }) : { connection: record() } });
    await show(); await click("添加连接"); await click("连接 邮件 · Mac"); await submitForm("确认连接");
    expect(dialog().textContent).toContain("打开系统设置");
    expect(dialog().textContent).not.toContain("unsafe");
    await click("重新查找"); await click("连接 邮件 · Mac"); await submitForm("确认连接");
    expect(requests.filter((r) => r.method === "POST").map((r) => r.body?.candidateId)).toEqual(["mail-1", "mail-2"]);
  });

  it("adds a new API connection without copying an existing application's id", async () => {
    const calls = mockHttp({ ...channels, "GET /api/connections/discover": { candidates: [] }, "POST /api/connections": { connection: makeConnection({ kind: "app" }) } });
    await show({}, { entryIntent: { id: "open", module: "connections", intent: "add-connection" } });
    await click("连接 GitHub");
    expect(dialog().textContent).toContain("官方 API");
    await fill("访问令牌", "fixture");
    await submitForm("确认连接");
    expect(calls.at(-1)?.body).toEqual({ kind: "app", category: "app", appId: "github", name: "GitHub", secrets: { apiKey: "fixture" }, remark: "", allAgentsAvailable: false });
  });
});

describe("connection access", () => {
  it("keeps a paused Home Assistant configuration off and never reuses its token for a different address", async () => {
    const snapshot = { baseUrl: "http://192.168.1.8:8123", enabled: false, connected: false, hasToken: true, curatedEntities: 0 };
    const calls = mockHttp({ "GET /api/assistant/home-assistant/migration": {}, "POST /api/assistant/home-assistant": { homeAssistant: snapshot } });
    await mount(<HomeAssistantConfigModal open connected localHost snapshot={snapshot} onClose={noop} />);
    expect(switches(dialog())[0]!.checked).toBeFalsy();
    await fill("局域网地址", "http://192.168.1.12:8123");
    expect(dialog().textContent).toContain("更换地址请重新输入令牌");
    expect(named("保存").hasAttribute("disabled")).toBe(true);
    await fill("长期访问令牌", "fixture");
    await submitForm();
    expect(calls.at(-1)?.body).toEqual({ baseUrl: "http://192.168.1.12:8123", token: "fixture", enabled: false });
  });

  it("changes only the selected row and preserves the old value if the owner update fails", async () => {
    const save = deferred<Response>();
    const calls = mockHttp({ ...channels, "PATCH /api/connections/c1": () => save.promise });
    const refresh = vi.fn();
    await show({ connections: [record(), record({ id: "c2", deviceName: "MacBook", deviceId: "mac", allAgentsAvailable: true })] }, { onRefresh: refresh });
    const target = switches()[0]!;
    await toggleInput(target);
    expect(switches()[0]).toBe(target);
    expect(target.disabled).toBeFalsy();
    expect(target.getAttribute("aria-readonly")).toBe("true");
    await toggleInput(target);
    expect(calls.filter((r) => r.method === "PATCH")).toHaveLength(1);
    expect(calls.at(-1)).toMatchObject({ key: "PATCH /api/connections/c1", body: { expectedRevision: 5, allAgentsAvailable: true } });
    await act(async () => save.resolve(Response.json({ error: "sensitive diagnostic text" }, { status: 409 })));
    expect(switches()[0]).toBe(target);
    expect(target.getAttribute("aria-readonly")).not.toBe("true");
    expect(switches().map((el) => !!el.checked)).toEqual([false, true]);
    expect(document.body.textContent).toContain("保存失败");
    expect(document.body.textContent).not.toContain("sensitive diagnostic text");
    expect(dialog()).toBeNull();
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("keeps the revision from opening details, supports clearing a note and distinguishes same-name devices", async () => {
    const calls = mockHttp({ ...channels, "PATCH /api/connections/c1": { connection: record({ revision: 6 }) } });
    const envs = [makeEnvNode({ kind: "reverse-ws", id: "device-001234", name: "Mac" }), makeEnvNode({ kind: "reverse-ws", id: "device-009876", name: "Mac" })];
    const one = record({ deviceId: envs[0]!.id, remark: "采购" }), two = record({ deviceId: envs[1]!.id, id: "c2", remark: "采购" });
    await show({ connections: [one, two] }, { envs });
    await click("管理 飞书 · Work · 采购 · Mac · 001234");
    await fill("备注", "");
    await show({ connections: [{ ...one, revision: 6 }, two] }, { envs });
    await submitForm();
    expect(calls.at(-1)?.body).toEqual({ expectedRevision: 5, remark: "", allAgentsAvailable: false });
  });

  it("refreshes status after resuming a device with the wrong account without carrying over the previous status", async () => {
    const requests = mockHttp({ ...channels, "POST /api/connections/c1/test": { connection: record({ deviceStatus: "needs_auth" }) } });
    await show({ connections: [record({ deviceStatus: "offline" })] });
    await click("管理 飞书 · Work · Office PC");
    await click("重新连接", "button", dialog());
    expect(requests.at(-1)?.path).toBe("/api/connections/c1/test");
    expect(dialog().textContent).not.toContain("设备离线");
    expect(dialog().textContent).toContain("原账号");
    expect(dialog().textContent).not.toContain("诊断");
  });

  it("opens local permissions only for the affected source and confirms disconnection", async () => {
    const calls = mockHttp({ ...channels, "POST /api/connections/permission-settings": { ok: true }, "DELETE /api/connections/notify?expectedRevision=5": { ok: true } });
    const c = record({ id: "notify", name: "macOS 通知中心", driverId: "macos-notifications", accountLabel: undefined, deviceName: "This Mac", deviceId: "local", deviceStatus: "needs_auth" });
    await show({ connections: [c] });
    await click("管理 macOS 通知中心 · This Mac");
    await click("打开系统设置");
    expect(calls.at(-1)?.body).toEqual({ kind: "full-disk-access" });
    await click("断开连接");
    expect(calls.filter((r) => r.method === "DELETE")).toHaveLength(0);
    await click("断开连接", "button", q('[role="alertdialog"]'));
    expect(calls.at(-1)?.key).toBe("DELETE /api/connections/notify?expectedRevision=5");
  });

  it("requires owner control to edit or share credentials and connections", async () => {
    mockHttp(channels);
    await show({ canManageHub: false, connections: [record(), makeConnection({ kind: "ssh" })] });
    expect(switches()).toHaveLength(2);
    expect(switches().every((el) => el.disabled)).toBe(true);
    expect(named("添加连接").hasAttribute("disabled")).toBe(true);
  });

  it("moves only reference records to memory and preserves their id without loading Telegram or discovery", async () => {
    const info = makeConnection({ id: "ref", kind: "custom", name: "旧资料", category: "information" });
    const calls = mockHttp({});
    await show({ connections: [record(), info] }, { informationOnly: true });
    await click("编辑旧资料");
    expect(prepare).toHaveBeenCalledWith({ category: "information", connectionId: "ref" });
    expect(document.body.textContent).not.toContain("飞书");
    expect(calls).toEqual([]);
  });
});
