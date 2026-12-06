import { act } from "react";
import { ApnsPushCategorySchema, PushChannelCreateRequestSchema, type PushChannelView } from "@kulo/protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDomHarness, type MockHttpReply } from "../../../test/helpers/dom-harness";
import { setLanguage } from "../../kulo-i18n";

const dom = createDomHarness();
let PushChannelsSection: typeof import("./push-channels-section").PushChannelsSection;
beforeAll(async () => {
  await dom.setup();
  ({ PushChannelsSection } = await import("./push-channels-section"));
});
afterEach(async () => {
  setLanguage("zh-CN");
  await dom.cleanup();
});
afterAll(() => dom.teardown());

const base = "/api/push/channels";
const accepted = { ok: true, status: 204 };
const initialPolicy = { enabled: true, triggerMode: "fallback_when_no_apns", contentPreview: null, categories: null } as const;
const webhook: PushChannelView = { ...initialPolicy, id: "hook-01", name: "回执通知", type: "webhook", endpointSummary: "https://hooks.example", ready: true, hasSigningSecret: true, hasAuthHeader: true };
const bark: PushChannelView = { ...initialPolicy, id: "bark-01", name: "随身通知", type: "bark", endpointSummary: "https://api.day.app", ready: true, hasDeviceKey: true, hasBarkEncryptKey: true };
const fail = (code: string, status: number) => Response.json({ code, error: "Untranslated server detail" }, { status });

async function start(initial: PushChannelView[] | Response = [], writes: Record<string, MockHttpReply> = {}, canManage = true) {
  await dom.unmount();
  const calls = dom.mockHttp({ [`GET ${base}`]: () => (initial instanceof Response ? initial.clone() : { canManagePushCredentials: canManage, vaultAvailable: true, channels: initial }), ...writes }, { requireNoRedirect: true });
  await dom.mount(<PushChannelsSection />);
  return calls;
}

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
const selectBtn = (name: string) => {
  const label = dom.named(name, 'label, [data-slot="label"]', dialog());
  return Array.from(dialog().querySelectorAll<HTMLElement>('button[aria-haspopup="listbox"]')).find((el) => el.getAttribute("aria-labelledby")?.split(" ").includes(label.id))!;
};
const choose = async (name: string, value: string) => {
  await dom.press(selectBtn(name));
  await dom.press(dom.named(value, '[role="option"]'));
};
const toggleInput = async (input: HTMLInputElement) => {
  input.checked = !input.checked;
  await dom.press(input);
};
const openAdvanced = async () => {
  const btn = dom.named("高级选项", "button", dialog());
  expect(btn.getAttribute("aria-expanded")).toBe("false");
  await dom.press(btn);
  expect(btn.getAttribute("aria-expanded")).toBe("true");
};

describe("external push channel settings", () => {
  const barkKey = "B".repeat(22);

  it.each([
    ["Bark URL", `https://api.day.app/${barkKey}/Sample/Message`, "Bark", "api.day.app", { type: "bark", serverOrigin: "https://api.day.app", deviceKey: barkKey }],
    ["bare Bark key", barkKey, "Bark", "api.day.app", { type: "bark", serverOrigin: "https://api.day.app", deviceKey: barkKey }],
    ["ntfy URL", "https://ntfy.sh/work-updates", "ntfy", "ntfy.sh", { type: "ntfy", serverOrigin: "https://ntfy.sh", topic: "work-updates" }],
    ["webhook URL", "https://hooks.example/api/hooks/sample", "Webhook", "hooks.example", { type: "webhook", url: "https://hooks.example/api/hooks/sample" }],
  ] as const)("detects %s, previews without saving, and confirms discard on dirty close", async (_label, raw, typeLabel, host, target) => {
    const calls = await start([], { [`POST ${base}/test-preview`]: () => accepted });
    await dom.press(dom.named("添加"));
    await dom.fill("推送地址", raw, dialog());
    expect(selectBtn("类型").textContent).toContain(typeLabel);
    expect(dom.field("名称", dialog()).value).toBe(host);
    await dom.press(dom.named("测试", "button", dialog()));
    expect(PushChannelCreateRequestSchema.parse(calls[1]?.body)).toEqual({ ...initialPolicy, ...target, name: host });
    expect(dialog().querySelector('[role="status"]')?.textContent).toContain("204");
    await dom.press(dom.named("关闭", "button", dialog()));
    const discard = document.querySelector<HTMLElement>('[role="alertdialog"]')!;
    expect(discard.textContent).toContain("放弃未保存的更改");
    await dom.press(dom.named("继续编辑", "button", discard));
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    await dom.press(dom.named("取消", "button", dialog()));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("localizes recovery errors, guards IME Enter, and validates manual ntfy basic auth & categories", async () => {
    await start([bark], { [`PATCH ${base}/${bark.id}`]: () => fail("connection_vault_key_missing", 503) });
    await dom.press(dom.named(`编辑 ${bark.name}`));
    await dom.fill("名称", "改名草稿", dialog());
    await dom.submitForm("保存");
    expect(dialog().querySelector('[role="alert"]')?.textContent).toContain("本地凭据库");
    await act(async () => setLanguage("en"));
    await dom.submitForm("Save");
    expect(dialog().querySelector('[role="alert"]')?.textContent).toContain("credential vault");
    await act(async () => setLanguage("zh-CN"));

    const calls = await start([], { [`POST ${base}/test-preview`]: vi.fn().mockReturnValueOnce({ ok: false, code: "outbound_blocked" }).mockReturnValue(accepted) });
    await dom.press(dom.named("添加"));
    expect(Array.from(dialog().querySelectorAll('[data-slot="label"]')).filter((l) => !l.closest('[data-slot="disclosure"]')).map((l) => l.textContent)).toEqual(["推送地址", "类型", "名称"]);
    await dom.fill("推送地址", "https://notify.example/desk", dialog());
    await choose("类型", "ntfy");
    await dom.fill("名称", "桌面通知", dialog());
    await openAdvanced();
    await toggleInput(dialog().querySelector<HTMLInputElement>('input[role="switch"]')!);
    await choose("锁屏通知预览", "仅标题");
    await choose("认证方式", "用户名和密码");
    await dom.fill("用户名", "user", dialog());
    await dom.fill("密码", "pass", dialog());
    const boxes = Array.from(dialog().querySelectorAll<HTMLInputElement>('input[type="checkbox"]:not([role="switch"])'));
    expect(boxes.map((b) => b.value).sort()).toEqual([...ApnsPushCategorySchema.options].sort());
    await toggleInput(boxes.find((b) => b.value === "reply_completed")!);
    await dom.press(dom.named("测试", "button", dialog()));
    expect(dialog().querySelector('[role="alert"]')?.textContent).toContain("安全策略拦截");
    await dom.press(dom.named("测试", "button", dialog()));
    expect(dialog().querySelector('[role="status"]')?.textContent).toContain("204");
    expect(PushChannelCreateRequestSchema.parse(calls.at(-1)?.body)).toMatchObject({ type: "ntfy", name: "桌面通知", triggerMode: "always_offline", contentPreview: "title" });
  });

  it("handles webhook signing secret create/rotation, draft preservation, and 403 read-only downgrade", async () => {
    const path = `${base}/${webhook.id}`;
    const calls = await start([webhook], {
      [`POST ${base}`]: () => ({ channel: { ...webhook, id: "hook-02", name: "hooks.example" }, signingSecret: "created-secret" }),
      [`POST ${path}/rotate-secret`]: () => ({ channel: webhook, signingSecret: "rotated-secret" }),
      [`PATCH ${path}`]: () => Response.json({ code: "apns_secure_transport_required", error: "ro" }, { status: 403 }),
    });
    await dom.press(dom.named("添加"));
    await dom.fill("推送地址", "https://hooks.example/work/fixture", dialog());
    await dom.submitForm("保存");
    expect(document.querySelector("code")?.textContent).toBe("created-secret");
    await dom.press(dom.named("复制"));
    expect(dom.clipboardWrites).toEqual(["created-secret"]);
    await dom.press(dom.named("关闭"));

    await dom.press(dom.named(`编辑 ${webhook.name}`));
    await dom.fill("名称", "回执草稿", dialog());
    await openAdvanced();
    await dom.press(dom.named("轮换签名密钥"));
    const panel = document.querySelector<HTMLElement>('[role="region"][aria-label*="签名密钥"]')!;
    expect([dialog().contains(panel), panel.querySelector("code")?.textContent]).toEqual([true, "rotated-secret"]);
    await dom.submitForm("保存");
    expect(calls.at(-1)?.route).toBe(`PATCH ${path}`);
    expect(document.body.textContent).toContain("只读");
    expect(document.querySelectorAll('section button, [role="switch"], [role="dialog"], [role="region"][aria-label*="签名密钥"]')).toHaveLength(0);
  });

  it("tests/toggles/deletes rows, clears saved Bark key, and handles read-only and owner-denied states", async () => {
    const path = `${base}/${bark.id}`;
    const calls = await start([bark, webhook], {
      [`POST ${path}/test`]: vi.fn().mockReturnValueOnce({ ok: false, code: "http_error", status: 503 }).mockReturnValue(accepted),
      [`PATCH ${path}`]: (b?: Record<string, unknown>) => ({ channel: { ...bark, ...(b as Partial<PushChannelView>) } }),
      [`DELETE ${path}`]: vi.fn().mockReturnValueOnce(fail("connection_vault_corrupt", 503)).mockReturnValueOnce({ ok: true }),
    });
    expect(Array.from(document.querySelectorAll('[role="columnheader"]'), (c) => c.textContent?.trim())).toEqual(["名称", "类型", "状态", "操作"]);
    await dom.press(dom.named(`测试 ${bark.name}`));
    expect(dom.named(`测试 ${bark.name}`).closest("tr")?.textContent).toContain("异常");
    await dom.press(dom.named(`测试 ${bark.name}`));
    expect(dom.named(`测试 ${bark.name}`).closest("tr")?.querySelector('[role="status"]')?.textContent).toContain("204");
    await toggleInput(dom.named(`启用 ${bark.name}`, 'input[role="switch"]') as HTMLInputElement);
    expect(calls.at(-1)?.body).toEqual({ enabled: false });

    await dom.press(dom.named(`编辑 ${bark.name}`));
    await openAdvanced();
    await toggleInput(dom.named("清除已保存的加密密钥", "label", dialog()).querySelector<HTMLInputElement>('input[type="checkbox"]')!);
    await dom.submitForm("保存");
    expect(calls.at(-1)?.body).toEqual({ type: "bark", barkEncryptKey: null });

    await dom.press(dom.named(`删除 ${bark.name}`));
    const confirm = document.querySelector<HTMLElement>('[role="alertdialog"]')!;
    await dom.press(dom.named("删除", "button", confirm));
    expect(confirm.querySelector('[role="alert"]')?.classList.contains("alert--danger")).toBe(true);
    await dom.press(dom.named("删除", "button", confirm));
    expect(document.querySelector("tbody")?.textContent).not.toContain(bark.name);

    await start([{ ...bark, ready: false }], {}, false);
    expect(document.body.textContent).toContain("只读");
    expect(document.querySelectorAll('section button, section [role="switch"]')).toHaveLength(0);

    await start(Response.json({ code: "device_owner_control_required", error: "Owner" }, { status: 403 }));
    expect(document.querySelector("section")).toBeNull();
  });
});
