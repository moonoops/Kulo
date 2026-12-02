import { createRequire } from "node:module";
import { act } from "react";
import type { Root } from "react-dom/client";
import { ApnsPushCategorySchema, PushChannelCreateRequestSchema, type PushChannelView } from "@kulo/protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { setLanguage } from "../../kulo-i18n";

const hubRequire = createRequire(new URL("../../../../hub/package.json", import.meta.url));
const { parseHTML } = hubRequire("linkedom") as {
  parseHTML(html: string): { document: Document; window: Window & typeof globalThis };
};
let createRoot: typeof import("react-dom/client").createRoot;
let PushChannelsSection: typeof import("./push-channels-section").PushChannelsSection;
let root: Root | undefined;
const restoreDOM: Array<() => void> = [];
const unexpectedRequests: string[] = [];
const clipboardWrites: string[] = [];

function defineMissing(target: object, key: string, value: unknown) {
  if (key in target) return;
  Object.defineProperty(target, key, { configurable: true, value, writable: true });
  restoreDOM.push(() => { Reflect.deleteProperty(target, key); });
}

beforeAll(async () => {
  const dom = parseHTML('<!doctype html><html><body class="kulo-ui"></body></html>');
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.document);
  Object.defineProperty(dom.document, "oninput", { value: null });
  for (const key of ["Node", "DocumentFragment", "Element", "HTMLElement", "SVGElement", "HTMLInputElement",
    "HTMLButtonElement", "HTMLSelectElement", "HTMLTextAreaElement", "Event", "CustomEvent", "MutationObserver"] as const) {
    vi.stubGlobal(key, dom.window[key]);
  }
  vi.stubGlobal("location", new URL("http://localhost/"));
  vi.stubGlobal("navigator", {
    userAgent: "Node.js", language: "zh-CN", platform: "MacIntel",
    clipboard: { writeText: async (value: string) => { clipboardWrites.push(value); } },
  });
  vi.stubGlobal("screen", { width: 1024, height: 768 });
  vi.stubGlobal("visualViewport", Object.assign(new EventTarget(), {
    width: 1024, height: 768, offsetTop: 0, offsetLeft: 0, pageTop: 0, pageLeft: 0, scale: 1,
  }));
  vi.stubGlobal("CSS", { escape: (value: string) => value.replace(/[^\w-]/g, c => "\\" + c), supports: () => false });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("NodeFilter", { SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3 });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("getComputedStyle", (element: HTMLElement) => element.style);
  defineMissing(Object.getPrototypeOf(dom.document.body.style), "getPropertyPriority", () => "");
  // React Aria measures the portal as it opens. LinkeDOM does not supply layout metrics.
  for (const key of ["scrollTop", "scrollLeft", "scrollWidth", "scrollHeight", "clientTop", "clientLeft",
    "clientWidth", "clientHeight", "offsetWidth", "offsetHeight"]) defineMissing(dom.window.HTMLElement.prototype, key, 0);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  ({ createRoot } = await import("react-dom/client"));
  ({ PushChannelsSection } = await import("./push-channels-section"));
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  setLanguage("zh-CN");
  document.body.replaceChildren();
  clipboardWrites.length = 0;
  expect(unexpectedRequests.splice(0)).toEqual([]);
});
afterAll(() => {
  restoreDOM.forEach(restore => restore());
  vi.unstubAllGlobals();
});

const base = "/api/push/channels";
const accepted = { ok: true, status: 204 };
const initialPolicy = { enabled: true, triggerMode: "fallback_when_no_apns", contentPreview: null, categories: null } as const;
const webhook: PushChannelView = {
  ...initialPolicy, id: "hook-01", name: "回执通知", type: "webhook", endpointSummary: "https://hooks.example",
  ready: true, hasSigningSecret: true, hasAuthHeader: true,
};
const bark: PushChannelView = {
  ...initialPolicy, id: "bark-01", name: "随身通知", type: "bark", endpointSummary: "https://api.day.app",
  ready: true, hasDeviceKey: true, hasBarkEncryptKey: true,
};
const vaultMessage = ["请在主机上检查或解锁本地凭据库后重试。", "Check or unlock the local credential vault on the host and try again."] as const;
const managementErrors = [
  ["connection_vault_key_missing", 503, ...vaultMessage],
  ["connection_vault_corrupt", 503, ...vaultMessage],
  ["cluster_handover_in_progress", 503, "主机正在切换，请稍后重试。", "Host handover is in progress. Try again shortly."],
  ["push_channel_not_found", 404, "该推送通道已不存在，请刷新列表。", "This push channel no longer exists. Refresh the list."],
] as const;
const targetErrors = [
  ["outbound_blocked", 400, "推送地址已被安全策略拦截，请检查主机地址或端口。", "This push URL is blocked by the outbound safety policy. Check the host or port."],
  ["invalid_target", 400, "推送地址无效，请检查后重试。", "The push URL is invalid. Check it and try again."],
] as const;
function failedRequest(code: string, status: number) {
  return Response.json({ code, error: "Untranslated server detail" }, { status });
}
type Call = { route: string; body?: Record<string, unknown> };
type Replies = Record<string, () => unknown>;

async function start(initial: PushChannelView[] | Response = [], writes: Replies = {}, canManage = true) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
    const route = `${init.method ?? "GET"} ${path}`;
    if (init.redirect !== "error") unexpectedRequests.push("Redirects permitted on " + route);
    calls.push({ route, body: init.body === undefined ? undefined : JSON.parse(String(init.body)) });
    if (route === "GET " + base) return initial instanceof Response ? initial.clone() :
      Response.json({ canManagePushCredentials: canManage, vaultAvailable: true, channels: initial });
    const respond = writes[route];
    if (!respond) {
      unexpectedRequests.push(route);
      throw new Error("Unexpected request " + route);
    }
    const reply = await respond();
    return reply instanceof Response ? reply : Response.json(reply);
  });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root!.render(<PushChannelsSection />));
  return calls;
}

function named(name: string, selector = "button", within: ParentNode = document): HTMLElement {
  const item = Array.from(within.querySelectorAll<HTMLElement>(selector)).find(el =>
    el.getAttribute("aria-label") === name || el.textContent?.trim() === name);
  if (!item) throw new Error(`Missing ${selector} named ${name}`);
  return item;
}
function dialog() {
  const item = document.querySelector<HTMLElement>('[role="dialog"]');
  if (!item) throw new Error("Expected an open channel dialog");
  return item;
}
function field(name: string) {
  const label = named(name, "label", dialog());
  const input = document.getElementById(label.getAttribute("for")!);
  if (!(input instanceof HTMLInputElement)) throw new Error("Missing labeled input " + name);
  return input;
}
async function press(target: HTMLElement) {
  expect(target.hasAttribute("disabled")).toBe(false);
  await act(async () => {
    const click = new Event("click", { bubbles: true, cancelable: true });
    target.dispatchEvent(Object.assign(click, { button: 0, detail: 0 }));
  });
}
async function fill(name: string, value: string) {
  const input = field(name);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function select(name: string) {
  const label = named(name, 'label, [data-slot="label"]', dialog());
  const trigger = Array.from(dialog().querySelectorAll<HTMLElement>('button[aria-haspopup="listbox"]'))
    .find(el => el.getAttribute("aria-labelledby")?.split(" ").includes(label.id));
  if (!trigger) throw new Error("Missing labeled select " + name);
  return trigger;
}
async function choose(name: string, value: string) {
  await press(select(name));
  await press(named(value, '[role="option"]'));
}
async function toggle(input: HTMLInputElement) {
  // LinkeDOM dispatches the click but does not implement native checkbox activation.
  input.checked = !input.checked;
  await press(input);
}
async function save(label = "保存") {
  const button = named(label, "button", dialog());
  expect(button.hasAttribute("disabled")).toBe(false);
  const form = document.getElementById(button.getAttribute("form")!) ?? button.closest("form");
  expect(form?.tagName).toBe("FORM");
  await act(async () => { form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
}
async function advanced() {
  const disclosure = named("高级选项", "button", dialog());
  expect(disclosure.getAttribute("aria-expanded")).toBe("false");
  await press(disclosure);
  expect(disclosure.getAttribute("aria-expanded")).toBe("true");
}
async function rotateWithDraft(name: string) {
  await press(named("编辑 " + webhook.name));
  await fill("名称", name);
  await advanced();
  await press(named("轮换签名密钥"));
}
function secretRegion(secret: string) {
  const regions = document.querySelectorAll<HTMLElement>('[role="region"][aria-label*="签名密钥"]');
  expect(regions.length).toBe(1);
  expect(regions[0]!.querySelector("code")?.textContent === secret).toBe(true);
  return regions[0]!;
}

describe("external push channel settings", () => {
  const barkKey = "B".repeat(22);
  const parseCases = [
    ["Bark example URL", `https://api.day.app/${barkKey}/Sample/Message?group=work`,
      "Bark", "api.day.app", { type: "bark", serverOrigin: "https://api.day.app", deviceKey: barkKey }],
    ["bare Bark key", barkKey, "Bark", "api.day.app", { type: "bark", serverOrigin: "https://api.day.app", deviceKey: barkKey }],
    ["ntfy URL", "https://ntfy.sh/work-updates", "ntfy", "ntfy.sh", { type: "ntfy", serverOrigin: "https://ntfy.sh", topic: "work-updates" }],
    ["webhook URL", "https://hooks.example/api/hooks/sample", "Webhook", "hooks.example", { type: "webhook", url: "https://hooks.example/api/hooks/sample" }],
  ] as const;
  it.each(parseCases)("detects %s and tests the normalized create request without saving", async (_label, raw, typeLabel, host, target) => {
    const calls = await start([], { ["POST " + base + "/test-preview"]: () => accepted });
    await press(named("添加"));
    const disclosure = named("高级选项", "button", dialog());
    expect(disclosure.getAttribute("aria-expanded")).toBe("false");
    await fill("推送地址", raw);
    expect(select("类型").textContent).toContain(typeLabel);
    expect(field("名称").value).toBe(host);
    await press(named("测试", "button", dialog()));
    expect(calls.map(call => call.route)).toEqual(["GET " + base, "POST " + base + "/test-preview"]);
    const parsed = PushChannelCreateRequestSchema.parse(calls[1]!.body);
    expect(parsed).toEqual({ ...initialPolicy, ...target, name: host });
    expect(dialog().querySelector('[role="status"]')?.textContent).toContain("204");
    await press(named("取消", "button", dialog()));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it.each([
    ...managementErrors, ...targetErrors,
    ["invalid_push_channel", 400, "推送通道参数无效，请检查填写内容。", "Push channel settings are invalid. Check your input."],
  ] as const)("shows the localized recovery for %s in the editor and keeps the draft", async (code, status, chinese, english) => {
    const update = "PATCH " + base + "/" + bark.id;
    await start([bark], { [update]: () => failedRequest(code, status) });
    await press(named("编辑 " + bark.name));
    expect(dialog().querySelector('[data-slot="modal-heading"]')?.textContent).toBe("编辑推送通道");
    await fill("名称", "修改中的名称");
    await save();
    expect(dialog().querySelector('[role="alert"]')?.textContent).toBe(chinese);
    expect(field("名称").value).toBe("修改中的名称");
    await act(async () => { setLanguage("en"); });
    await save("Save");
    expect(dialog().querySelector('[role="alert"]')?.textContent).toBe(english);
  });

  it.each(targetErrors)("explains %s when the preview reports a failed delivery", async (code, _status, chinese) => {
    const preview = "POST " + base + "/test-preview";
    await start([], { [preview]: () => ({ ok: false, code }) });
    await press(named("添加"));
    await fill("推送地址", barkKey);
    await press(named("测试", "button", dialog()));
    const alert = dialog().querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("测试失败");
    expect(alert?.textContent).toContain(chinese);
  });

  it("uses the channel term throughout create validation, limits and secure access errors", async () => {
    const create = vi.fn().mockReturnValueOnce(failedRequest("push_channels_limit_reached", 400))
      .mockReturnValueOnce(failedRequest("forbidden", 403));
    await start([], { ["POST " + base]: create });
    expect(document.querySelector('[aria-label="外部通知通道"]')).not.toBeNull();
    expect(document.body.textContent).toContain("尚未添加外部通知通道。");
    await press(named("添加"));
    expect(dialog().querySelector('[data-slot="modal-heading"]')?.textContent).toBe("添加推送通道");
    await fill("推送地址", barkKey);
    await fill("名称", "无效\t名称");
    await save();
    expect(dialog().querySelector('[role="alert"]')?.textContent).toBe("请检查通道名称和设置。");
    expect(create).not.toHaveBeenCalled();
    await fill("名称", "随身通知");
    await save();
    expect(dialog().querySelector('[role="alert"]')?.textContent).toBe("最多可添加 32 个推送通道。");
    await save();
    expect(dialog().querySelector('[role="alert"]')?.textContent).toBe("请通过主机或安全连接管理推送通道。");
  });

  it("keeps Enter in the IME while composing and allows the next ordinary Enter to save", async () => {
    const update = "PATCH " + base + "/" + bark.id;
    const renamed = { ...bark, name: "随身提醒" };
    const calls = await start([bark], { [update]: () => ({ channel: renamed }) });
    await press(named("编辑 " + bark.name));
    await fill("名称", renamed.name);
    for (const [isComposing, keyCode, prevent] of [[true, 13, true], [false, 229, true], [false, 13, false]] as const) {
      const enter = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "Enter", isComposing, keyCode });
      await act(async () => { field("名称").dispatchEvent(enter); });
      expect(enter.defaultPrevented).toBe(prevent);
      if (prevent) {
        expect(calls.map(call => call.route)).toEqual(["GET " + base]);
        expect(field("名称").value).toBe(renamed.name);
      }
    }
    // LinkeDOM leaves native implicit form submission to the caller.
    await save();
    expect(calls.map(call => call.route)).toEqual(["GET " + base, update]);
    expect(calls.at(-1)?.body).toEqual({ name: renamed.name });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("manually selects self-hosted ntfy and sends only the selected auth, preview and event settings", async () => {
    const test = vi.fn().mockReturnValueOnce({ ok: false, code: "http_error", status: 429 }).mockReturnValue(accepted);
    const calls = await start([], { ["POST " + base + "/test-preview"]: test });
    await press(named("添加"));
    const mainLabels = Array.from(dialog().querySelectorAll('[data-slot="label"]'))
      .filter(label => !label.closest('[data-slot="disclosure"]')).map(label => label.textContent);
    expect(mainLabels).toEqual(["推送地址", "类型", "名称"]);
    await fill("推送地址", "https://notify.example/desk");
    expect(select("类型").textContent).toContain("Webhook");
    await choose("类型", "ntfy");
    await fill("名称", "桌面通知");
    await advanced();
    const switchInput = dialog().querySelector<HTMLInputElement>('input[role="switch"]')!;
    expect(switchInput.checked).toBe(false);
    await toggle(switchInput);
    await choose("锁屏通知预览", "仅标题");
    await choose("认证方式", "Bearer Token");
    expect(field("Token").type).toBe("password");
    await fill("Token", "sample-only-bearer");
    await choose("认证方式", "用户名和密码");
    expect(field("密码").type).toBe("password");
    await fill("用户名", "sample-user");
    await fill("密码", "sample-only-password");
    const boxes = Array.from(dialog().querySelectorAll<HTMLInputElement>('input[type="checkbox"]:not([role="switch"])'));
    expect(boxes.map(box => box.value).sort()).toEqual([...ApnsPushCategorySchema.options].sort());
    expect(boxes.every(box => box.checked)).toBe(true);
    await toggle(boxes.find(box => box.value === "reply_completed")!);
    await press(named("测试", "button", dialog()));
    expect(dialog().querySelector('[role="alert"]')?.textContent).toContain("429");
    await press(named("测试", "button", dialog()));
    expect(dialog().querySelector('[role="status"]')?.textContent).toContain("204");
    expect(calls.map(call => call.route)).toEqual(["GET " + base, "POST " + base + "/test-preview", "POST " + base + "/test-preview"]);
    const request = PushChannelCreateRequestSchema.parse(calls.at(-1)!.body);
    expect(request).toMatchObject({ type: "ntfy", name: "桌面通知", serverOrigin: "https://notify.example", topic: "desk",
      triggerMode: "always_offline", contentPreview: "title" });
    expect(request.type === "ntfy" && request.auth?.type === "basic" && request.auth.username === "sample-user" &&
      request.auth.password === "sample-only-password").toBe(true);
    expect(request.categories?.slice().sort()).toEqual(ApnsPushCategorySchema.options.filter(category => category !== "reply_completed").sort());
  });

  it("requires at least one event and saves a new selection without resending hidden credentials", async () => {
    const initial: PushChannelView = { ...bark, categories: ["ticket_failed"] };
    const updated: PushChannelView = { ...bark, categories: ["assistant_alert"] };
    const patch = "PATCH " + base + "/" + bark.id;
    const calls = await start([initial], { [patch]: () => ({ channel: updated }) });
    await press(named("编辑 " + bark.name));
    await advanced();
    const box = (category: string) => dialog().querySelector<HTMLInputElement>(`input[type="checkbox"][value="${category}"]`)!;
    await toggle(box("ticket_failed"));
    await save();
    expect(dialog().querySelector('[role="alert"]')?.textContent).toContain("至少");
    expect(calls.map(call => call.route)).toEqual(["GET " + base]);
    await toggle(box("assistant_alert"));
    await save();
    expect(calls.at(-1)).toEqual({ route: patch, body: { categories: ["assistant_alert"] } });
  });

  it("reveals the webhook signing secret only after create or rotation, with explicit copy and dismissal", async () => {
    const createSecret = "sample-created-signature";
    const rotatedSecret = "sample-rotated-signature";
    const create = "POST " + base;
    const rotate = "POST " + base + "/" + webhook.id + "/rotate-secret";
    const row = { ...webhook, name: "hooks.example" };
    const calls = await start([], {
      [create]: () => ({ channel: row, signingSecret: createSecret }),
      [rotate]: () => ({ channel: row, signingSecret: rotatedSecret }),
    });
    await press(named("添加"));
    const url = "https://hooks.example/work/fixture";
    await fill("推送地址", url);
    await advanced();
    await fill("Authorization 请求头（可选）", "Bearer fixture-header");
    await save();
    const body = PushChannelCreateRequestSchema.parse(calls.find(call => call.route === create)?.body);
    expect(body.type === "webhook" && body.url === url && body.authHeader === "Bearer fixture-header").toBe(true);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.querySelector("code")?.textContent === createSecret).toBe(true);
    await press(named("复制"));
    expect(clipboardWrites.length === 1 && clipboardWrites[0] === createSecret).toBe(true);
    await press(named("关闭"));
    expect(document.body.textContent?.includes(createSecret)).toBe(false);
    await press(named("编辑 " + row.name));
    expect(field("推送地址").value).toBe("");
    await advanced();
    expect(field("Authorization 请求头（可选）").value).toBe("");
    expect(document.body.textContent?.includes(createSecret)).toBe(false);
    await press(named("轮换签名密钥"));
    expect(calls.find(call => call.route === rotate)).toEqual({ route: rotate, body: undefined });
    expect(document.querySelector("code")?.textContent === rotatedSecret).toBe(true);
    await press(named("复制"));
    expect(clipboardWrites.length === 2 && clipboardWrites[1] === rotatedSecret).toBe(true);
    await press(named("关闭"));
    expect(document.body.textContent?.includes(rotatedSecret)).toBe(false);
  });

  it.each([
    ["dismissed before Save", true],
    ["kept through Save", false],
  ] as const)("preserves webhook edits and the one-time rotated key (%s)", async (_case, dismissBeforeSave) => {
    const secret = "sample-rotation-with-draft";
    const path = base + "/" + webhook.id;
    const rotate = "POST " + path + "/rotate-secret";
    const renamed = { ...webhook, name: "新的回执名称" };
    const calls = await start([webhook], {
      [rotate]: () => ({ channel: webhook, signingSecret: secret }),
      ["PATCH " + path]: () => ({ channel: renamed }),
    });
    await rotateWithDraft("回执草稿");
    expect(calls.at(-1)).toEqual({ route: rotate, body: undefined });
    expect(field("名称").value).toBe("回执草稿");
    const panel = secretRegion(secret);
    expect(dialog().contains(panel)).toBe(true);
    await press(named("复制", "button", panel));
    expect(clipboardWrites.length === 1 && clipboardWrites[0] === secret).toBe(true);
    if (dismissBeforeSave) {
      await press(named("关闭", "button", panel));
      expect(dialog().textContent?.includes(secret)).toBe(false);
    }
    await fill("名称", renamed.name);
    await save();
    expect(calls.at(-1)).toEqual({ route: "PATCH " + path, body: { name: renamed.name } });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    if (!dismissBeforeSave) {
      const remaining = secretRegion(secret);
      expect(named("外部通知", "h2").closest("section")?.contains(remaining)).toBe(true);
      await press(named("关闭", "button", remaining));
    }
    expect(document.querySelector('[role="region"][aria-label*="签名密钥"]')).toBeNull();
    expect(document.body.textContent?.includes(secret)).toBe(false);
    expect(named("编辑 " + renamed.name)).toBeDefined();
  });

  it("removes the credential editor and rotated secret when saving loses secure transport access", async () => {
    const secret = "sample-rotate-before-denied";
    const path = base + "/" + webhook.id;
    const calls = await start([webhook], {
      ["POST " + path + "/rotate-secret"]: () => ({ channel: webhook, signingSecret: secret }),
      ["PATCH " + path]: () => Response.json({ code: "apns_secure_transport_required", error: "Secure connection required" }, { status: 403 }),
    });
    await rotateWithDraft("新名称");
    expect(dialog().contains(secretRegion(secret))).toBe(true);
    await fill("Authorization 请求头（可选）", "Bearer sample-draft");
    await save();
    expect(calls.filter(call => !call.route.startsWith("GET ")).map(call => call.route)).toEqual(["POST " + path + "/rotate-secret", "PATCH " + path]);
    expect(document.body.textContent).toContain("只读");
    expect(document.querySelector("tbody")?.textContent).toContain(webhook.name);
    expect(document.querySelectorAll('section button, [role="switch"], [role="dialog"], input[type="password"], [role="region"][aria-label*="签名密钥"]')).toHaveLength(0);
    expect(document.body.textContent?.includes(secret)).toBe(false);
  });

  it("tests the saved channel bodylessly with a blank address and sends only edited metadata or an explicit credential clear", async () => {
    const path = base + "/" + bark.id;
    const renamed = { ...bark, name: "改名后" };
    const update = vi.fn().mockReturnValueOnce({ channel: renamed }).mockReturnValue({ channel: { ...renamed, hasBarkEncryptKey: false } });
    const calls = await start([bark], { ["POST " + path + "/test"]: () => accepted, ["PATCH " + path]: update });
    await press(named("编辑 " + bark.name));
    expect(field("推送地址").value).toBe("");
    await advanced();
    expect(field("加密密钥（可选）").type).toBe("password");
    expect(field("加密密钥（可选）").value).toBe("");
    await press(named("测试", "button", dialog()));
    expect(calls.at(-1)).toEqual({ route: "POST " + path + "/test", body: undefined });
    expect(dialog().querySelector('[role="status"]')?.textContent).toMatch(/已保存.*204/);
    await save();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(update).not.toHaveBeenCalled();
    await press(named("编辑 " + bark.name));
    await fill("名称", renamed.name);
    await save();
    expect(calls.at(-1)).toEqual({ route: "PATCH " + path, body: { name: renamed.name } });
    await press(named("编辑 " + renamed.name));
    await advanced();
    const clear = named("清除已保存的加密密钥", "label", dialog()).querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    await toggle(clear);
    await save();
    expect(calls.at(-1)).toEqual({ route: "PATCH " + path, body: { type: "bark", barkEncryptKey: null } });
  });

  it("tests a replacement Bark address with its newly entered encryption key without changing the saved channel", async () => {
    const preview = "POST " + base + "/test-preview";
    const calls = await start([bark], { [preview]: () => accepted });
    await press(named("编辑 " + bark.name));
    await fill("推送地址", "https://bark.example/new-device");
    await advanced();
    const newKey = "k".repeat(32);
    await fill("加密密钥（可选）", newKey);
    await press(named("测试", "button", dialog()));
    const parsed = PushChannelCreateRequestSchema.parse(calls.at(-1)?.body);
    expect(parsed.type === "bark" && parsed.serverOrigin === "https://bark.example" &&
      parsed.deviceKey === "new-device" && parsed.barkEncryptKey === newKey).toBe(true);
    expect(dialog().querySelector('[role="status"]')?.textContent).toContain("204");
    await press(named("取消", "button", dialog()));
    expect(calls.map(call => call.route)).toEqual(["GET " + base, preview]);
  });

  it("tests and toggles one table row and deletes it only after confirmation", async () => {
    const path = base + "/" + bark.id;
    const test = vi.fn().mockReturnValueOnce({ ok: false, code: "http_error", status: 503 }).mockReturnValue(accepted);
    const calls = await start([bark, webhook], {
      ["POST " + path + "/test"]: test,
      ["PATCH " + path]: () => ({ channel: { ...bark, enabled: false } }),
      ["DELETE " + path]: () => ({ ok: true }),
    });
    expect(Array.from(document.querySelectorAll('[role="columnheader"]'), cell => cell.textContent?.trim())).toEqual(["名称", "类型", "状态", "操作"]);
    await press(named("测试 " + bark.name));
    expect(calls.at(-1)).toEqual({ route: "POST " + path + "/test", body: undefined });
    const testedRow = () => named("测试 " + bark.name).closest("tr")!;
    expect(testedRow().querySelector('[role="alert"]')?.textContent).toContain("503");
    expect(testedRow().textContent).toContain("异常");
    await press(named("测试 " + bark.name));
    expect(testedRow().querySelector('[role="status"]')?.textContent).toContain("204");
    const toggleChannel = named("启用 " + bark.name, 'input[role="switch"]') as HTMLInputElement;
    expect(toggleChannel.checked).toBe(true);
    await toggle(toggleChannel);
    expect(calls.at(-1)).toEqual({ route: "PATCH " + path, body: { enabled: false } });
    expect((named("启用 " + bark.name, 'input[role="switch"]') as HTMLInputElement).checked).toBe(false);
    await press(named("删除 " + bark.name));
    const confirm = () => document.querySelector<HTMLElement>('[role="alertdialog"]')!;
    expect(confirm().textContent).toContain(bark.name);
    await press(named("取消", "button", confirm()));
    expect(confirm()).toBeNull();
    expect(calls.some(call => call.route.startsWith("DELETE "))).toBe(false);
    await press(named("删除 " + bark.name));
    await press(named("删除", "button", confirm()));
    expect(calls.at(-1)).toEqual({ route: "DELETE " + path, body: undefined });
    expect(document.querySelector("tbody")?.textContent).not.toContain(bark.name);
    expect(document.querySelector("tbody")?.textContent).toContain(webhook.name);
  });

  it.each(managementErrors)("shows the recovery for %s from a row action", async (code, status, chinese) => {
    const test = "POST " + base + "/" + bark.id + "/test";
    await start([bark], { [test]: () => failedRequest(code, status) });
    await press(named("测试 " + bark.name));
    expect(document.querySelector('section [role="alert"]')?.textContent).toBe(chinese);
    expect(named("编辑 " + bark.name).hasAttribute("disabled")).toBe(false);
  });

  it.each(targetErrors)("explains %s when testing a saved channel from the list", async (code, _status, chinese) => {
    const test = "POST " + base + "/" + bark.id + "/test";
    await start([bark], { [test]: () => ({ ok: false, code }) });
    await press(named("测试 " + bark.name));
    expect(document.querySelector('tbody [role="alert"]')?.textContent).toContain(chinese);
  });

  it("uses the per-action fallbacks and shows deletion errors in the confirmation's danger alert", async () => {
    const path = base + "/" + bark.id;
    const unknown = () => failedRequest("unexpected", 500);
    const remove = vi.fn().mockReturnValueOnce(failedRequest("connection_vault_corrupt", 503)).mockImplementation(unknown);
    await start([bark], { ["PATCH " + path]: unknown, ["POST " + path + "/test"]: unknown, ["DELETE " + path]: remove });
    await toggle(named("启用 " + bark.name, 'input[role="switch"]') as HTMLInputElement);
    expect(document.querySelector('section [role="alert"]')?.textContent).toBe("更新通道失败。");
    await press(named("测试 " + bark.name));
    expect(document.querySelector('section [role="alert"]')?.textContent).toBe("发送测试通知失败。");
    await press(named("删除 " + bark.name));
    const confirm = document.querySelector<HTMLElement>('[role="alertdialog"]')!;
    for (const message of [vaultMessage[0], "删除通道失败。"]) {
      await press(named("删除", "button", confirm));
      const alert = confirm.querySelector('[role="alert"]');
      expect(alert?.classList.contains("alert--danger")).toBe(true);
      expect(alert?.querySelector('[data-slot="alert-indicator"]')).not.toBeNull();
      expect(alert?.querySelector('[data-slot="alert-content"]')?.textContent).toBe(message);
      expect(document.querySelector("tbody")?.textContent).toContain(bark.name);
    }
    await press(named("取消", "button", confirm));
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it("shows redacted channels and a read-only notice without any management actions", async () => {
    const calls = await start([{ ...bark, ready: false }, { ...webhook, lastErrorCode: "timeout", lastErrorAt: 42 }], {}, false);
    expect(document.body.textContent).toContain("外部通知");
    expect(document.body.textContent).toContain("只读");
    for (const channel of [bark, webhook]) expect(document.querySelector("tbody")?.textContent).toContain(channel.name);
    expect(document.querySelector("tbody")?.textContent).toContain("待就绪");
    expect(document.querySelector("tbody")?.textContent).toContain("异常");
    expect(document.querySelectorAll('section button, section [role="switch"], [role="dialog"]')).toHaveLength(0);
    expect(calls.map(call => call.route)).toEqual(["GET " + base]);
  });

  it("omits the entire section when the Hub denies owner control", async () => {
    const calls = await start(Response.json({ code: "device_owner_control_required", error: "Owner required" }, { status: 403 }));
    expect(calls.map(call => call.route)).toEqual(["GET " + base]);
    expect(document.querySelector("section")).toBeNull();
    expect(document.body.textContent).not.toContain("外部通知");
  });
});
