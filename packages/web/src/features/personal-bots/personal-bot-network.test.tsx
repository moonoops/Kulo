import { act } from "react";
import type { PersonalBridgeAccountView, RemoteBridgeIngressStatus } from "@kulo/protocol";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { deferred } from "../../../test/helpers/react-harness";

const dom = createDomHarness();
const { click, field, fill, find, mount, mockHttp, named, q, qa } = dom;
const advanced = "高级", url = "自定义公网 HTTPS 地址（可选）", save = "保存网络配置";
const isHiddenInFold = (el: Element | undefined) => {
  const panel = el?.closest('[data-slot="disclosure-content"], [data-slot="disclosure"]');
  if (!panel) return false;
  return panel.getAttribute("aria-hidden") === "true"
    || panel.hasAttribute("hidden")
    || panel.closest('[data-slot="disclosure"]')?.getAttribute("data-expanded") !== "true";
};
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
    "GET /api/remote-agents/bots/muse/muse-ble-pair": { accountId: "muse", supported: true, state: "idle" },
    "GET /api/avatars/catalog": {},
  });
  function Settings() {
    return <PersonalBotsModule connected controller={usePersonalBots(true)} onOpenPersonalBot={vi.fn()} />;
  }
  await mount(<Settings />);
  expect(find(advanced, "button")).toBeUndefined();
  return () => calls.filter((call) => call.method !== "GET").map((call) => call.body);
}

it("keeps optional bio and network changes inside Connect > Advanced, with independent retry, save, and discard", async () => {
  const pending = deferred<RemoteBridgeIngressStatus>();
  let ingress: RemoteBridgeIngressStatus = { mode: "none", connected: false };
  let attempts = 0;
  const writes = await open(() => ({ bots: [], ingress }), () => ++attempts === 1
    ? Response.json({ error: "请检查地址" }, { status: 400 }) : pending.promise);
  await click("连接");
  expect(named(advanced).getAttribute("aria-expanded")).toBe("false");
  expect(named(advanced).closest('[role="dialog"]')?.getAttribute("aria-label")).toBe("连接第三方 Agent");
  expect(isHiddenInFold(find("简介（可选）", "label"))).toBe(true);
  expect(isHiddenInFold(find(url, "label"))).toBe(true);
  await click(advanced);
  expect(isHiddenInFold(find("简介（可选）", "label"))).toBe(false);
  expect(isHiddenInFold(find(url, "label"))).toBe(false);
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
  await click(advanced);
  expect(field(url).value).toBe(custom.publicBaseUrl);
});

it("allows existing connections to switch to the relay without copying a stale setup URL", async () => {
  let ingress = custom;
  const writes = await open(() => ({ ingress, bots: [{ ...bot, mcpUrl: ingress.publicBaseUrl + "/a/muse/mcp" }] }), () => (ingress = relay));
  await click("管理 Muse");
  await click("连接信息", '[role="menuitem"]');
  expect(named(advanced).getAttribute("aria-expanded")).toBe("false");
  await click(advanced);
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
  expect(find(advanced, "button")).toBeUndefined();
});

it("keeps an unsaved URL through a refresh and retries a failed read without repeating the write", async () => {
  let ingress = relay, failRead = false;
  const writes = await open(
    () => failRead ? Response.json({ error: "刷新失败" }, { status: 503 }) : { ingress, bots: [] },
    () => { failRead = true; return ingress = custom; },
  );
  await click("连接");
  await click(advanced);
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

it("renders the 3 dynamic setup sections (receive, send, advanced) across Muse, Gemini, Grok, and Dots", async () => {
  const allBots: PersonalBridgeAccountView[] = [
    { ...bot, accountId: "muse", agentKind: "muse", label: "我的 Muse", mcpUrl: relay.publicBaseUrl + "/a/muse/mcp" },
    { ...bot, accountId: "gemini-agent", agentKind: "gemini-agent", label: "Spark 晨报", deliveryMode: "receive_only", mcpUrl: relay.publicBaseUrl + "/a/gemini-agent/mcp" },
    { ...bot, accountId: "grok-bot", agentKind: "grok-bot", label: "我的 Grok", mcpUrl: relay.publicBaseUrl + "/a/grok-bot/mcp" },
    { ...bot, accountId: "dots", agentKind: "dots", label: "我的 Dots", mcpUrl: relay.publicBaseUrl + "/a/dots/mcp" },
  ];
  const { PersonalBotsModule } = await import("./personal-bots-settings");
  const { usePersonalBots } = await import("./use-personal-bots");
  let bleState: Record<string, unknown> = { accountId: "muse", supported: true, state: "idle", hostName: "MyMac" };
  const calls = mockHttp({
    "GET /api/remote-agents/bots": () => ({ ingress: relay, bots: allBots }),
    "GET /api/remote-agents/bots/muse/muse-ble-pair": () => bleState,
    "POST /api/remote-agents/bots/muse/muse-ble-pair": () => (bleState = {
      accountId: "muse", supported: true, state: "advertising", bleName: "MG-B2C3", nodeId: "gadget-a1b2c3", hostName: "MyMac",
    }),
    "DELETE /api/remote-agents/bots/muse/muse-ble-pair": () => (bleState = { accountId: "muse", supported: true, state: "idle", hostName: "MyMac" }),
    "PATCH /api/remote-agents/bots/muse": () => ({ ...allBots[0]!, hasMuseSdk: true, museSdkNodeId: "node-1", deliveryMode: "push_sdk" }),
    "GET /api/avatars/catalog": {},
  });
  function Settings() {
    return <PersonalBotsModule connected controller={usePersonalBots(true)} onOpenPersonalBot={vi.fn()} />;
  }
  await mount(<Settings />);

  // Meta Muse: 3 sections + 1-click Bluetooth pairing in Section 2;
  // read-only payloads and manual pairing.json fallback stay tucked inside Advanced
  await click("管理 我的 Muse");
  await click("连接信息", '[role="menuitem"]');
  let dialog = q('[role="dialog"]');
  let text = dialog.textContent ?? "";
  expect(text).toContain("接收 Meta Muse 的消息");
  expect(text).toContain("发送消息给 Meta Muse");
  expect(text).toContain("MCP Events（SEP-3415）");
  expect(text).toContain("meta/muse-gadget-sdk");
  expect(text).toContain("2 MiB");
  expect(text).toContain("开始蓝牙配对");
  expect(text).toContain("高级");
  expect(qa(".kulo-personal-bot-codebox", dialog).filter((el) => !isHiddenInFold(el))).toHaveLength(0);
  expect(isHiddenInFold(find("手动导入配对凭据（pairing.json，备用）", "label"))).toBe(true);
  expect(isHiddenInFold(find("目标会话 ID（可选）", "label"))).toBe(true);

  // Clicking "开始蓝牙配对" starts BLE advertising and shows host name, short MG-XXXX device name, and Apple ID Bluetooth tip
  await click("开始蓝牙配对");
  const advertisingText = q('[role="dialog"]').textContent ?? "";
  expect(advertisingText).toContain("MG-B2C3");
  expect(advertisingText).toContain("MyMac");
  expect(advertisingText).toContain("同 Apple ID 设备连接提示");
  expect(advertisingText).toContain("设置 → 蓝牙");
  await click("停止蓝牙配对");

  // Expanding Advanced exposes manual pairing.json fallback, optional session ID, and read-only MCP payload
  // (and does NOT show the obsolete Bluetooth advertisement mode dropdown)
  await click(advanced);
  expect(q('[role="dialog"]').textContent).not.toContain("蓝牙广播模式");
  expect(qa(".kulo-personal-bot-codebox", q('[role="dialog"]')).filter((el) => !isHiddenInFold(el)).length).toBeGreaterThanOrEqual(1);
  expect(isHiddenInFold(find("手动导入配对凭据（pairing.json，备用）", "label"))).toBe(false);
  expect(isHiddenInFold(find("目标会话 ID（可选）", "label"))).toBe(false);
  const pairingId = named("手动导入配对凭据（pairing.json，备用）", "label").getAttribute("for");
  const pairingArea = pairingId ? document.getElementById(pairingId) as HTMLTextAreaElement : null;
  expect(pairingArea).toBeInstanceOf(HTMLTextAreaElement);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      pairingArea!,
      '{"access_token":"a","refresh_token":"r","node_id":"node-1"}',
    );
    pairingArea!.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click("保存 SDK 配置");
  expect(calls.some((c) => c.method === "PATCH" && JSON.stringify(c.body).includes("musePairingJson"))).toBe(true);
  await click("完成");

  // Gemini Agent: receive + unsupported outbound notice + advanced (read-only URL tucked in Advanced)
  await click("管理 Spark 晨报");
  await click("连接信息", '[role="menuitem"]');
  dialog = q('[role="dialog"]');
  text = dialog.textContent ?? "";
  expect(text).toContain("接收 Gemini Agent 的消息");
  expect(text).toContain("发送消息给 Gemini Agent");
  expect(text).toContain("暂不支持向 Gemini Agent 发送消息");
  expect(text).toContain("高级");
  expect(qa(".kulo-personal-bot-codebox", dialog).filter((el) => !isHiddenInFold(el))).toHaveLength(0);
  await click("完成");

  // Grok Bot: receive + webhook fields + advanced (read-only URL & prompt tucked in Advanced)
  await click("管理 我的 Grok");
  await click("连接信息", '[role="menuitem"]');
  dialog = q('[role="dialog"]');
  text = dialog.textContent ?? "";
  expect(text).toContain("接收 Grok Bot 的消息");
  expect(text).toContain("发送消息给 Grok Bot");
  expect(text).toContain("Grok Webhook 地址");
  expect(text).toContain("高级");
  expect(qa(".kulo-personal-bot-codebox", dialog).filter((el) => !isHiddenInFold(el))).toHaveLength(0);
  await click(advanced);
  expect(qa(".kulo-personal-bot-codebox", q('[role="dialog"]')).filter((el) => !isHiddenInFold(el))).toHaveLength(2);
  await click("完成");

  // GPT Dots: receive + copy instruction button + advanced (read-only URL & prompt tucked in Advanced)
  await click("管理 我的 Dots");
  await click("连接信息", '[role="menuitem"]');
  dialog = q('[role="dialog"]');
  text = dialog.textContent ?? "";
  expect(text).toContain("接收 GPT Dots 的消息");
  expect(text).toContain("发送消息给 GPT Dots");
  expect(text).toContain("复制配置指令");
  expect(text).toContain("高级");
  expect(qa(".kulo-personal-bot-codebox", dialog).filter((el) => !isHiddenInFold(el))).toHaveLength(0);
  await click(advanced);
  expect(qa(".kulo-personal-bot-codebox", q('[role="dialog"]')).filter((el) => !isHiddenInFold(el))).toHaveLength(2);
  await click("完成");
});

it("shows Bluetooth permission prompt state with host name and prominent same-Apple-ID Bluetooth restart tip", async () => {
  vi.useFakeTimers();
  try {
    let bleState: Record<string, unknown> = { accountId: "muse", supported: true, state: "idle", hostName: "StudioMini" };
    const { PersonalBotsModule } = await import("./personal-bots-settings");
    const { usePersonalBots } = await import("./use-personal-bots");
    mockHttp({
      "GET /api/remote-agents/bots": () => ({ ingress: relay, bots: [{ ...bot, mcpUrl: relay.publicBaseUrl + "/a/muse/mcp" }] }),
      "GET /api/remote-agents/bots/muse/muse-ble-pair": () => bleState,
      "POST /api/remote-agents/bots/muse/muse-ble-pair": () => (bleState = {
        accountId: "muse", supported: true, state: "awaiting_permission", hostName: "StudioMini",
      }),
      "DELETE /api/remote-agents/bots/muse/muse-ble-pair": () => (bleState = {
        accountId: "muse", supported: true, state: "idle", hostName: "StudioMini",
      }),
      "GET /api/avatars/catalog": {},
    });
    function Settings() {
      return <PersonalBotsModule connected controller={usePersonalBots(true)} onOpenPersonalBot={vi.fn()} />;
    }
    await mount(<Settings />);
    await click("管理 Muse");
    await click("连接信息", '[role="menuitem"]');
    const initialText = q('[role="dialog"]').textContent ?? "";
    expect(initialText).toContain("同 Apple ID 设备连接提示");
    expect(initialText).toContain("登录相同 Apple ID 的设备尝试连接时");
    expect(initialText).toContain("设置 → 蓝牙");

    await click("开始蓝牙配对");

    let text = q('[role="dialog"]').textContent ?? "";
    expect(text).toContain("等待蓝牙权限授权");
    expect(text).toContain("StudioMini");

    // Transition to advertising via polling
    bleState = { accountId: "muse", supported: true, state: "advertising", bleName: "MG-9F1A", hostName: "StudioMini" };
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    text = q('[role="dialog"]').textContent ?? "";
    expect(text).toContain("MG-9F1A");
    expect(text).toContain("同 Apple ID 设备连接提示");

    await click("停止蓝牙配对");
  } finally {
    vi.useRealTimers();
  }
});
