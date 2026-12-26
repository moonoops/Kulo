import { act } from "react";
import type { PersonalBridgeAccountView, RemoteBridgeIngressStatus } from "@kulo/protocol";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { deferred } from "../../../test/helpers/react-harness";

const dom = createDomHarness();
const { click, field, fill, find, mount, mockHttp, named, q, qa } = dom;
const network = "高级网络选项", url = "自定义公网 HTTPS 地址（可选）", save = "保存网络配置";
const custom: RemoteBridgeIngressStatus = { mode: "custom_https", publicBaseUrl: "https://test.example.com", connected: true };
const relay: RemoteBridgeIngressStatus = { mode: "official_relay", publicBaseUrl: "https://bridge.example.com/b/sample", connected: true };
const bot: PersonalBridgeAccountView = {
  accountId: "muse", agentKind: "muse", label: "Muse", enabled: true, connected: true,
  hasToken: true, hasWebhook: false, privacyTier: "public_safe", createdAt: 1, updatedAt: 2,
};

beforeAll(async () => {
  await dom.setup();
  vi.stubGlobal("Image", window.Image);
});
afterEach(async () => { await dom.cleanup(); vi.restoreAllMocks(); });
afterAll(() => dom.teardown());

async function open(snapshot: () => unknown, saveIngress: () => unknown) {
  const { PersonalBotsModule } = await import("./personal-bots-settings");
  const { usePersonalBots } = await import("./use-personal-bots");
  const calls = mockHttp({
    "GET /api/remote-agents/bots": snapshot,
    "PUT /api/remote-agents/bridge/ingress": saveIngress,
    "GET /api/avatars/catalog": {},
  });
  function Settings() {
    return <PersonalBotsModule connected controller={usePersonalBots(true)} onOpenPersonalBot={vi.fn()} />;
  }
  await mount(<Settings />);
  expect(find(network, "button")).toBeUndefined();
  return () => calls.filter((call) => call.method !== "GET").map((call) => call.body);
}

it("keeps network changes inside Connect, with independent retry, save, and discard", async () => {
  const pending = deferred<RemoteBridgeIngressStatus>();
  let ingress: RemoteBridgeIngressStatus = { mode: "none", connected: false };
  let attempts = 0;
  const writes = await open(() => ({ bots: [], ingress }), () => ++attempts === 1
    ? Response.json({ error: "请检查地址" }, { status: 400 }) : pending.promise);
  await click("连接");
  expect(named(network).getAttribute("aria-expanded")).toBe("false");
  expect(named(network).closest('[role="dialog"]')?.getAttribute("aria-label")).toBe("连接第三方 Agent");
  await click(network);
  await fill(url, custom.publicBaseUrl!);
  expect(named("开启并继续").hasAttribute("disabled")).toBe(true);
  await click("取消");
  await click("继续编辑");
  expect(field(url).value).toBe(custom.publicBaseUrl);
  expect(writes()).toHaveLength(0);
  await click(save);
  expect(q('[role="dialog"]').textContent).toContain("请检查地址");
  expect(field(url).value).toBe(custom.publicBaseUrl);
  await click(save);
  expect(named("取消").hasAttribute("disabled")).toBe(true);
  expect(named("关闭").hasAttribute("disabled")).toBe(true);
  expect(field(url).disabled || field(url).readOnly).toBeTruthy();
  await act(async () => { ingress = custom; pending.resolve(custom); });
  expect(writes()).toEqual(Array(2).fill({ mode: "custom_https", publicBaseUrl: custom.publicBaseUrl }));
  expect(named("添加并连接").hasAttribute("disabled")).toBe(false);
  await fill(url, "https://discard.example.com");
  await click("取消");
  await click("放弃更改");
  expect(qa('[role="dialog"]')).toHaveLength(0);
  await click("连接");
  await click(network);
  expect(field(url).value).toBe(custom.publicBaseUrl);
});

it("allows existing connections to switch to the relay without copying a stale setup URL", async () => {
  let ingress = custom;
  const writes = await open(() => ({ ingress, bots: [{ ...bot, mcpUrl: ingress.publicBaseUrl + "/a/muse/mcp" }] }), () => (ingress = relay));
  await click("管理 Muse");
  await click("连接信息", '[role="menuitem"]');
  expect(named(network).getAttribute("aria-expanded")).toBe("false");
  await click(network);
  expect(field(url).value).toBe(custom.publicBaseUrl);
  await fill(url, "");
  expect(named("进入对话").hasAttribute("disabled")).toBe(true);
  await click("完成");
  await click("继续编辑");
  await click(save);
  expect(writes()).toEqual([{ mode: "official_relay", officialRelayOptIn: true }]);
  expect(field(url).value).toBe("");
  await click("仅复制");
  expect(dom.clipboardWrites[0]).toContain(relay.publicBaseUrl + "/a/muse/mcp");
  expect(dom.clipboardWrites[0]).not.toContain(custom.publicBaseUrl);
  await click("完成");
  expect(q('[role="alertdialog"]')).toBeNull();
  expect(find(network, "button")).toBeUndefined();
});

it("keeps an unsaved URL through a refresh and retries a failed read without repeating the write", async () => {
  let ingress = relay, failRead = false;
  const writes = await open(
    () => failRead ? Response.json({ error: "刷新失败" }, { status: 503 }) : { ingress, bots: [] },
    () => { failRead = true; return ingress = custom; },
  );
  await click("连接");
  await click(network);
  await fill(url, custom.publicBaseUrl!);
  ingress = { ...custom, publicBaseUrl: "https://other.example.com" };
  await act(async () => { window.dispatchEvent(new Event("kulo:personal-bots-updated")); });
  expect(field(url).value).toBe(custom.publicBaseUrl);
  await click(save);
  const dialog = q('[role="dialog"]');
  expect(dialog.textContent).toContain("刷新失败");
  expect(named("添加并连接").hasAttribute("disabled")).toBe(true);
  failRead = false;
  await click("重试", "button", dialog);
  expect(field(url).value).toBe(custom.publicBaseUrl);
  expect(named("添加并连接").hasAttribute("disabled")).toBe(false);
  expect(writes()).toEqual([{ mode: "custom_https", publicBaseUrl: custom.publicBaseUrl }]);
});
