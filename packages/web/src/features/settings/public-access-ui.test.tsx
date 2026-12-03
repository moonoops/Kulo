import { Buffer } from "node:buffer";
import { createRequire } from "node:module";
import { act, type ReactNode } from "react";
import type { Root } from "react-dom/client";
import { formatDeviceChatInvitation, formatDeviceInstallerInstructions } from "@kulo/protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type {
  ApnsPushConfigView, CloudP2pView, DeviceInterconnectionView, DiscoverableRelayCandidate, InterconnectedDevice,
  MobileInvitation, MobileInvitationData, PeerConnectionEndpoint, PublicAccessRuntimeStatus,
} from "@kulo/protocol";

const hubRequire = createRequire(new URL("../../../../hub/package.json", import.meta.url));
const { parseHTML } = hubRequire("linkedom") as {
  parseHTML(html: string): { document: Document; window: Window & typeof globalThis };
};

let createRoot: typeof import("react-dom/client").createRoot;
let AddDeviceModal: typeof import("./add-device-modal").AddDeviceModal;
let MachinesModule: typeof import("./machines-module").MachinesModule;
let MobilePairingPanel: typeof import("./mobile-pairing-panel").MobilePairingPanel;
let PublicAccessModal: typeof import("./public-access-modal").PublicAccessModal;
let root: Root | undefined;
let unexpectedRequests: string[] = [];
const restoreDOM: Array<() => void> = [];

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
  for (const key of ["Node", "DocumentFragment", "Element", "HTMLElement", "SVGElement",
    "HTMLInputElement", "HTMLButtonElement", "HTMLSelectElement", "HTMLTextAreaElement",
    "Event", "CustomEvent", "MutationObserver"] as const) vi.stubGlobal(key, dom.window[key]);
  vi.stubGlobal("location", new URL("http://localhost/"));
  vi.stubGlobal("screen", { width: 1024, height: 768 });
  vi.stubGlobal("visualViewport", Object.assign(new EventTarget(), { width: 1024, height: 768,
    offsetTop: 0, offsetLeft: 0, pageTop: 0, pageLeft: 0, scale: 1 }));
  vi.stubGlobal("CSS", { escape: (s: string) => s.replace(/[^\w-]/g, (c) => `\\${c}`), supports: () => false });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  defineMissing(Object.getPrototypeOf(dom.document.body.style), "getPropertyPriority", () => "");
  vi.stubGlobal("NodeFilter", { SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3 });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("getComputedStyle", (element: HTMLElement) => element.style);
  defineMissing(dom.window.Element.prototype, "getAnimations", () => []);
  // Portals read geometry when they open. A layout-free DOM has zero-sized elements.
  for (const key of ["scrollTop", "scrollLeft", "scrollWidth", "scrollHeight", "clientTop", "clientLeft",
    "clientWidth", "clientHeight", "offsetWidth", "offsetHeight"]) {
    defineMissing(dom.window.HTMLElement.prototype, key, 0);
  }
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  ({ createRoot } = await import("react-dom/client"));
  ({ AddDeviceModal } = await import("./add-device-modal"));
  ({ MachinesModule } = await import("./machines-module"));
  ({ MobilePairingPanel } = await import("./mobile-pairing-panel"));
  ({ PublicAccessModal } = await import("./public-access-modal"));
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  vi.useRealTimers();
  document.body.replaceChildren();
  const unexpected = unexpectedRequests;
  unexpectedRequests = [];
  expect(unexpected).toEqual([]);
});
afterAll(() => {
  restoreDOM.forEach(restore => restore());
  vi.unstubAllGlobals();
});

async function mount(content: ReactNode) {
  root ??= createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root!.render(content));
}

function find(text: string, selector: string, scope: ParentNode = document): HTMLElement | undefined {
  return Array.from(scope.querySelectorAll<HTMLElement>(selector)).find((element) =>
    (element.getAttribute("aria-label") ?? element.textContent)?.trim() === text);
}

function named(text: string, selector = "button", scope: ParentNode = document): HTMLElement {
  const element = find(text, selector, scope);
  expect(element, selector + " named " + text).toBeDefined();
  return element!;
}

async function press(target: HTMLElement) {
  expect(target.hasAttribute("disabled")).toBe(false);
  await act(async () => {
    target.dispatchEvent(Object.assign(new Event("click", { bubbles: true, cancelable: true }), { button: 0, detail: 0 }));
  });
}

function field(name: string): HTMLInputElement {
  const id = named(name, "label").getAttribute("for");
  const input = id && document.getElementById(id);
  expect(input).toBeInstanceOf(HTMLInputElement);
  return input as HTMLInputElement;
}

async function fill(name: string, value: string) {
  const input = field(name);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function submitSettings() {
  const save = named("保存");
  expect(save.getAttribute("type")).toBe("submit");
  expect(save.hasAttribute("disabled")).toBe(false);
  const form = document.getElementById(save.getAttribute("form")!);
  expect(form?.tagName).toBe("FORM");
  await act(async () => { form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
}

function mockHttp(routes: Record<string, unknown>) {
  const requests: { key: string; body?: Record<string, unknown> }[] = [];
  vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
    const key = (init.method ?? "GET") + " " + path;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ key, body });
    if (!Object.hasOwn(routes, key)) {
      unexpectedRequests.push(key);
      throw new Error("Unexpected request: " + key);
    }
    const reply = routes[key];
    const result = typeof reply === "function" ? await reply(body) : reply;
    return result instanceof Response ? result : Response.json(result ?? {});
  });
  return requests;
}

const primary: InterconnectedDevice = {
  id: "host", name: "主机 A", kind: "local", deviceKind: "computer", status: "online", rootDir: "/host",
};
const relay: InterconnectedDevice = {
  id: "relay", name: "VPS", kind: "ssh", deviceKind: "computer", status: "online", rootDir: "/relay", publicRelayCapable: true,
};
const detected: DiscoverableRelayCandidate = {
  deviceId: relay.id, name: relay.name, detectedPublicIps: ["203.0.113.8"], defaultPort: 7790,
};
const lanUrl = "http://192.168.1.10:7788";
const directUrl = "https://host.example:7790";
const relayUrl = "https://relay.example:7790";
const enabled = { enabled: true, port: 7790 };

function devices(items: InterconnectedDevice[], overrides: Partial<DeviceInterconnectionView> = {}): DeviceInterconnectionView {
  return {
    enabled: true, role: "hub", hubId: "hub", hubName: primary.name, currentDeviceId: relay.id,
    canManageHub: true, canManagePublicAccess: true, sshSupported: false, hubUrls: [lanUrl],
    devices: items, ...overrides,
  };
}

describe("PublicAccessModal", () => {
  it("shows advanced options for a cluster primary whose standby card is absent", async () => {
    const view = devices([primary], { primaryNodeId: primary.id, preferredPrimaryNodeId: primary.id, clusterEpoch: 1 });
    await mount(<PublicAccessModal device={primary} view={view} onClose={vi.fn()} onSaved={vi.fn()} />);
    await press(named("高级设置"));
    expect(named("降级后允许中继", "label")).toBeDefined();
  });

  it("shows the demotion switch inside the cluster host's advanced disclosure and saves trimmed fields", async () => {
    const host = { ...primary, publicAccess: enabled };
    const view = devices([host, { ...relay, clusterRole: "standby" }]);
    const updated = { ...view, clusterEpoch: 2 };
    const saved = vi.fn();
    const requests = mockHttp({ "PUT /api/devices/host/public-access": updated });
    await mount(<PublicAccessModal device={host} view={view} onClose={vi.fn()} onSaved={saved} />);
    expect(named("公网直连设置", '[role="dialog"]').textContent).toContain("启用公网直连");
    const advanced = named("高级设置");
    expect(advanced.getAttribute("aria-expanded")).toBe("false");
    await press(advanced);
    expect(advanced.getAttribute("aria-expanded")).toBe("true");
    const sw = named("降级后允许中继", "label").querySelector<HTMLInputElement>('input[role="switch"]');
    expect(sw?.checked).toBe(false);
    // linkedom delivers click events but leaves native checkbox activation to the caller.
    sw!.checked = true;
    await press(sw!);
    await fill("公网地址或域名", "  testing.example  ");
    await fill("监听端口", " 7791 ");
    await fill("外部端口", " 9443 ");
    await submitSettings();
    expect(requests).toEqual([{
      key: "PUT /api/devices/host/public-access",
      body: { enabled: true, port: 7791, customHost: "testing.example", externalPort: 9443, allowRelay: true },
    }]);
    expect(saved).toHaveBeenCalledExactlyOnceWith(updated);
  });

  it.each([["host", primary, "启用公网直连"], ["relay", relay, "启用公网中继"]] as const)(
    "keeps the %s form free of cluster options and omits whitespace-only optional settings from PUT",
    async (_kind, device, switchLabel) => {
      const view = devices([primary, relay]);
      const requests = mockHttp({ ["PUT /api/devices/" + device.id + "/public-access"]: view });
      const candidate = device === relay ? detected : undefined;
      await mount(<PublicAccessModal device={device} view={view} candidate={candidate} onClose={vi.fn()} onSaved={vi.fn()} />);
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(switchLabel);
      expect(find("高级设置", "button")).toBeUndefined();
      expect(document.body.textContent).not.toContain("降级后允许中继");
      expect(field("监听端口").value).toBe("7790");
      if (candidate) expect(field("公网地址或域名").placeholder).toBe(detected.detectedPublicIps[0]);
      await fill("公网地址或域名", "   ");
      await fill("外部端口", "   ");
      await submitSettings();
      expect(requests.at(0)?.body).toMatchObject({ enabled: !!candidate, port: 7790 });
      expect(requests.at(0)?.body).not.toHaveProperty("customHost");
      expect(requests.at(0)?.body).not.toHaveProperty("externalPort");
      expect(requests).toHaveLength(1);
    },
  );

  it("re-checks the saved endpoint, renders failure in an Alert and updates status on retry", async () => {
    const host = { ...primary, publicAccess: enabled, publicAccessStatus: { state: "unverified_local" as const } };
    const reply = vi.fn().mockReturnValueOnce(Response.json({ error: "测试测点离线" }, { status: 503 }))
      .mockReturnValueOnce({ state: "ready", effectiveOrigin: directUrl });
    const requests = mockHttp({ "POST /api/devices/host/public-access/verify": reply });
    const view = devices([host]);
    await mount(<PublicAccessModal device={host} view={view} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(document.querySelector('[role="status"]')?.textContent).toBe("公网待实测");
    await press(named("重新检测"));
    const alert = document.querySelector('[role="alert"][data-slot="alert-root"]');
    expect(alert?.textContent).toContain("测试测点离线");
    await press(named("重试", "button", alert!));
    expect(document.querySelector('[role="status"]')?.textContent).toBe("公网直连");
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(requests.map((request) => request.key)).toEqual(Array(2).fill("POST /api/devices/host/public-access/verify"));
  });

  it("preserves a standby host's saved direct settings while its relay switch stays off", async () => {
    const standby = { ...relay, clusterRole: "standby" as const, publicAccess: { ...enabled, allowRelay: false, externalPort: 9443 } };
    const view = devices([primary, standby]);
    const requests = mockHttp({ "PUT /api/devices/relay/public-access": view });
    await mount(<PublicAccessModal device={standby} view={view} onClose={vi.fn()} onSaved={vi.fn()} />);
    const sw = named("启用公网中继", "label").querySelector<HTMLInputElement>('input[role="switch"]');
    expect(sw?.checked).toBe(false);
    expect(field("外部端口").value).toBe("9443");
    await submitSettings();
    expect(requests.at(0)?.body).toEqual(standby.publicAccess);
  });

  it("keeps the edited values after an unsuccessful PUT and closes only after a successful save", async () => {
    const view = devices([relay]);
    let finish!: (value: Response) => void;
    const pending = new Promise<Response>(resolve => { finish = resolve; });
    const save = vi.fn().mockReturnValueOnce(pending).mockReturnValueOnce(view);
    const requests = mockHttp({ "PUT /api/devices/relay/public-access": save });
    const onSaved = vi.fn(), onClose = vi.fn();
    await mount(<PublicAccessModal device={relay} view={view} candidate={detected} onClose={onClose} onSaved={onSaved} />);
    await fill("公网地址或域名", "  relay.example  ");
    const submit = named("保存");
    await submitSettings();
    expect(submit.hasAttribute("data-pending")).toBe(true);
    await act(async () => { finish(Response.json({ error: "端口已被占用" }, { status: 409 })); });
    expect(document.querySelector('[role="alert"][data-slot="alert-root"]')?.textContent).toContain("端口已被占用");
    expect(field("公网地址或域名").value).toBe("  relay.example  ");
    expect(onClose).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
    await press(named("重试", "button", document.querySelector('[role="alert"]')!));
    expect(requests.map(r => r.body?.customHost)).toEqual(["relay.example", "relay.example"]);
    expect(onSaved).toHaveBeenCalledExactlyOnceWith(view);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

async function openDeviceActions(device: InterconnectedDevice) {
  const name = device.name + "操作";
  await press(named(name, "button", named(device.name, '[role="listitem"]')));
  return named(name, '[role="menu"]');
}

const offlinePushConfig: ApnsPushConfigView = {
  configured: false, enabled: false, ready: false, canManageApnsCredentials: true, keyScope: "both",
  sandboxReady: false, productionReady: false, source: "none", bundleId: "io.kulo.app", hasPrivateKey: false,
  contentPreview: "title", vaultAvailable: true, registeredDevices: [], pushRelayEnabled: false,
};
const cloudP2pOffConfig: CloudP2pView = {
  enabled: false, signalOrigin: "https://signal.kulo.dev", canManageCloudP2p: true, hubGrantReady: false,
  vaultAvailable: true, roomEpoch: 1, pairedGrantCount: 0,
};

function expectImeEnterGuard(input: HTMLElement) {
  for (const [isComposing, keyCode, prevented] of [[true, 13, true], [false, 229, true], [false, 13, false]] as const) {
    const enter = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "Enter", isComposing, keyCode });
    input.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(prevented);
  }
}

describe("device cards and public access management", () => {
  it("allows a name to be composed before Enter submits the rename form", async () => {
    mockHttp({ "GET /api/devices": devices([primary, relay]) });
    await mount(<MachinesModule envs={[]} />);
    const menu = await openDeviceActions(primary);
    await press(named("重命名", '[role="menuitem"]', menu));
    expectImeEnterGuard(field("主机名称"));
  });

  it("refreshes push settings after pairing closes and after device removal on a legacy host without rendering a duplicate registered-devices list", async () => {
    const phone: InterconnectedDevice = { id: "phone", name: "iPhone", kind: "reverse-ws", deviceKind: "ios", status: "online", rootDir: "" };
    let view = devices([primary], { currentDeviceId: primary.id, canManageHub: undefined });
    let pushRelayEnabled = false;
    let registeredDevices: ApnsPushConfigView["registeredDevices"] = [];
    const requests = mockHttp({
      "GET /api/devices": () => view,
      "GET /api/mobile/push/config": () => ({ ...offlinePushConfig, pushRelayEnabled, registeredDevices }),
      "GET /api/mobile/cloud/p2p/config": () => cloudP2pOffConfig,
      "GET /api/push/channels": { canManagePushCredentials: true, vaultAvailable: true, channels: [] },
      "DELETE /api/devices/phone": () => {
        registeredDevices = [];
        view = { ...view, devices: [primary] };
      },
    });
    await mount(<MachinesModule envs={[]} />);
    const offlinePushSwitch = () => document.querySelector<HTMLInputElement>('input[type="checkbox"][aria-label="离线推送"]');
    expect(offlinePushSwitch()?.checked).toBe(false);
    expect(document.querySelector('ul[aria-label="已注册设备"]')).toBeNull();
    await press(named("添加设备"));
    view = { ...view, devices: [primary, phone] };
    pushRelayEnabled = true;
    registeredDevices = [{ deviceId: phone.id, deviceName: phone.name, environment: "production", bundleId: offlinePushConfig.bundleId,
      tokenPrefix: "01234567…", online: true, foreground: false, hasPushToStartToken: false, activeLiveActivityCount: 0, updatedAt: 1 }];
    await press(named("关闭添加设备"));
    expect(offlinePushSwitch()?.checked).toBe(true);
    expect(document.querySelector('ul[aria-label="已注册设备"]')).toBeNull();
    expect(document.body.textContent).not.toContain("已注册设备");

    const menu = await openDeviceActions(phone);
    await press(named("移除设备", '[role="menuitem"]', menu));
    await press(named("移除设备", "button", document.querySelector('[role="alertdialog"]')!));
    expect(document.querySelector('ul[aria-label="已注册设备"]')).toBeNull();
    expect(requests.filter(request => request.key === "GET /api/mobile/push/config")).toHaveLength(3);
  });

  it("pairs each public status text with the matching semantic Chip and hides disabled endpoints", async () => {
    const cases: [InterconnectedDevice, PublicAccessRuntimeStatus["state"], string, string][] = [
      [primary, "ready", "公网直连", "success"], [relay, "ready", "公网中继", "success"],
      [relay, "unverified_local", "公网待实测", "warning"], [relay, "starting", "公网检查中", "default"],
      [relay, "verifying", "公网检查中", "default"], [relay, "unreachable", "公网不可达", "danger"],
    ];
    const cards = cases.map(([device, state], i) => ({
      ...device, id: device.id + i, name: device.name + i,
      publicAccess: enabled, publicAccessStatus: { state, error: "请检查映射端口" },
    }));
    const off = { ...relay, publicAccess: { ...enabled, enabled: false }, publicAccessStatus: { state: "ready" as const } };
    mockHttp({ "GET /api/devices": devices([...cards, off]) });
    await mount(<MachinesModule envs={[]} />);
    cases.forEach(([, state, label, color], i) => {
      const card = named(cards[i]!.name, '[role="listitem"]');
      const chip = named(label, '[data-slot="chip"]', card);
      for (const token of ["chip--sm", "chip--soft", "chip--" + color]) expect(chip.classList.contains(token)).toBe(true);
      expect(card.textContent?.includes("请检查映射端口")).toBe(state === "unreachable");
    });
    expect(named(off.name, '[role="listitem"]').textContent).not.toContain("公网");
  });

  it("shows only the offline chip on a disconnected relay and groups both ports in its settings", async () => {
    const offline: InterconnectedDevice = {
      ...relay, status: "offline", publicAccess: { ...enabled, allowRelay: true },
      publicAccessStatus: { state: "unreachable", error: "节点当前离线。" },
    };
    mockHttp({ "GET /api/devices": devices([primary, offline], { currentDeviceId: primary.id, canManageHub: false }) });
    await mount(<MachinesModule envs={[]} />);
    const card = named(offline.name, '[role="listitem"]');
    expect(Array.from(card.querySelectorAll('[data-slot="chip"]'), chip => chip.textContent?.trim())).toEqual(["离线"]);
    expect(card.textContent).not.toContain("节点当前离线。");

    const menu = await openDeviceActions(offline);
    await press(named("公网中继设置", '[role="menuitem"]', menu));
    const dialog = named("公网中继设置", '[role="dialog"]');
    const ports = dialog.querySelector(".kulo-form-grid.kulo-form-grid--pair");
    expect(ports?.contains(field("监听端口"))).toBe(true);
    expect(ports?.contains(field("外部端口"))).toBe(true);
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain("节点当前离线。");
  });

  it("restricts the host menu to rename and direct settings, then opens the host form", async () => {
    mockHttp({ "GET /api/devices": devices([primary, relay], { canManageStandby: true }) });
    await mount(<MachinesModule envs={[]} />);
    const menu = await openDeviceActions(primary);
    expect(Array.from(menu.querySelectorAll('[role="menuitem"]'), item => item.textContent?.trim()).sort())
      .toEqual(["公网直连设置", "重命名"].sort());
    await press(named("公网直连设置", '[role="menuitem"]', menu));
    expect(named("公网直连设置", '[role="dialog"]').textContent).toContain("启用公网直连");
  });

  it("lets a relay-capable computer with no detected public IP open relay settings under independent permission", async () => {
    mockHttp({ "GET /api/devices": devices([primary, relay], { canManageHub: false, canManageStandby: false }) });
    await mount(<MachinesModule envs={[]} />);
    const menu = await openDeviceActions(relay);
    expect(menu.textContent).not.toContain("移除设备");
    await press(named("公网中继设置", '[role="menuitem"]', menu));
    expect(named("公网中继设置", '[role="dialog"]').textContent).toContain("启用公网中继");
  });

  it.each([primary, relay])("withholds public entries for $name even from a device manager without public access permission", async (device) => {
    mockHttp({ "GET /api/devices": devices([primary, relay], { canManageHub: true, canManagePublicAccess: false }) });
    await mount(<MachinesModule envs={[]} />);
    const menu = await openDeviceActions(device);
    expect(menu.textContent).toContain("重命名");
    expect(menu.textContent).not.toContain("公网");
  });

  it("omits relay setup for a computer without relay capability", async () => {
    const oldPeer = { ...relay, publicRelayCapable: false };
    mockHttp({ "GET /api/devices": devices([primary, oldPeer]) });
    await mount(<MachinesModule envs={[]} />);
    const menu = await openDeviceActions(oldPeer);
    expect(menu.textContent).toContain("重命名");
    expect(menu.textContent).not.toContain("公网");
  });
});

const endpoints: PeerConnectionEndpoint[] = [
  { route: "lan", origin: lanUrl }, { route: "public", origin: directUrl, tlsPinned: true },
  { route: "relay", origin: relayUrl, relayNodeId: relay.id, relayNodeName: relay.name, tlsPinned: true },
  { route: "tailscale", origin: "https://100.64.0.10:7790" },
];
const connection = (candidates: PeerConnectionEndpoint[]) => ({
  hubId: "hub", spkiSHA256: "a".repeat(64), candidates,
  tailscale: { mode: "system", state: "Running", loginAvailable: false },
});
function mobileInvitation(id: string, candidates: PeerConnectionEndpoint[] = endpoints): MobileInvitation {
  const deviceId = "phone-" + id;
  const expiresAt = Date.now() + 600_000;
  const data: MobileInvitationData = {
    kind: "kulo.mobile.invite", version: 2, hubId: "hub", hubName: primary.name, deviceId, expiresAt,
    invitationId: id, invitationToken: "test-invitation-token", spkiSHA256: "a".repeat(64), candidates,
  };
  return { id, deviceId, expiresAt, qrValue: "kulo://pair?data=" + Buffer.from(JSON.stringify(data)).toString("base64url") };
}

describe("mobile pairing routes", () => {
  it("confirms quick relay setup, waits for revocation before creating a replacement QR and shows the resulting routes", async () => {
    const view = devices([primary, relay], { discoverableRelays: [detected] });
    const updated = devices([primary, { ...relay, publicAccess: { ...enabled, allowRelay: true } }]);
    let released!: () => void;
    const revocation = new Promise<void>(resolve => { released = resolve; });
    const initialRoutes = endpoints.filter(e => e.route !== "relay");
    const invite = vi.fn().mockReturnValueOnce(mobileInvitation("old", initialRoutes)).mockReturnValueOnce(mobileInvitation("new"));
    const onInvitation = vi.fn();
    const requests = mockHttp({
      "GET /api/mobile/connection": vi.fn().mockReturnValueOnce(connection(initialRoutes))
        .mockReturnValue(connection(endpoints)),
      "POST /api/mobile/invitations": invite,
      "PUT /api/devices/relay/public-access": updated,
      "DELETE /api/mobile/invitations/old": () => revocation,
      "DELETE /api/mobile/invitations/new": {},
    });
    await mount(<MobilePairingPanel view={view} onInvitation={onInvitation} onRefresh={vi.fn()} />);
    expect(document.body.textContent).toContain("局域网 · 公网直连 · Tailscale");
    const qr = () => document.querySelector('[role="img"] svg')?.innerHTML;
    const originalQr = qr();
    expect(originalQr).toBeTruthy();
    await press(named("启用「VPS」公网中继"));
    expect(named("公网中继设置", '[role="dialog"]').textContent).toContain("启用公网中继");
    expect(requests.map(r => r.key)).not.toContain("PUT /api/devices/relay/public-access");
    await submitSettings();
    const writes = () => requests.filter(request => !request.key.startsWith("GET")).map(request => request.key);
    const beforeRetirement = ["POST /api/mobile/invitations", "PUT /api/devices/relay/public-access", "DELETE /api/mobile/invitations/old"];
    expect(writes()).toEqual(beforeRetirement);
    expect(requests.find(r => r.key.startsWith("PUT"))?.body).toMatchObject({ enabled: true, allowRelay: true });
    expect(onInvitation.mock.calls).toEqual([["phone-old"]]);
    await act(async () => { released(); });
    expect(writes()).toEqual([...beforeRetirement, "POST /api/mobile/invitations"]);
    expect(onInvitation.mock.calls).toEqual([["phone-old"], ["phone-new"]]);
    expect(qr()).toBeTruthy();
    expect(qr()).not.toBe(originalQr);
    expect(document.body.textContent).toContain("局域网 · 公网直连 · 公网中继（VPS） · Tailscale");
  });

  it("retains the routing summary but hides quick enable without public access permission", async () => {
    mockHttp({
      "GET /api/mobile/connection": connection(endpoints),
      "POST /api/mobile/invitations": mobileInvitation("read"),
      "DELETE /api/mobile/invitations/read": {},
    });
    const view = devices([primary, relay], { canManagePublicAccess: false, discoverableRelays: [detected] });
    await mount(<MobilePairingPanel view={view} onInvitation={vi.fn()} onRefresh={vi.fn()} />);
    expect(document.body.textContent).toContain("局域网 · 公网直连 · 公网中继（VPS） · Tailscale");
    expect(find("启用「VPS」公网中继", "button")).toBeUndefined();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("reopens settings or generates a fresh QR when the enabled relay becomes unreachable", async () => {
    const routes = endpoints.filter(e => e.route !== "relay");
    const failed = devices([primary, { ...publicRelay, publicAccessStatus: { state: "unreachable", error: "连接超时" } }]);
    const onInvitation = vi.fn();
    const render = (view: DeviceInterconnectionView) => mount(<MobilePairingPanel view={view} onInvitation={onInvitation} onRefresh={vi.fn()} />);
    mockHttp({
      "GET /api/mobile/connection": connection(routes),
      "PUT /api/devices/relay/public-access": failed,
      "POST /api/mobile/invitations": vi.fn().mockReturnValueOnce(mobileInvitation("old", routes)).mockReturnValue(mobileInvitation("new", routes)),
      "DELETE /api/mobile/invitations/old": {}, "DELETE /api/mobile/invitations/new": {},
    });
    await render(devices([primary, relay], { discoverableRelays: [detected] }));
    await press(named("启用「VPS」公网中继"));
    await submitSettings();
    expect(named("直接生成二维码").hasAttribute("disabled")).toBe(false);
    await render(failed);
    expect(document.querySelector('[role="alert"].alert--warning')?.textContent).toMatch(/公网不可达.*连接超时/);
    await press(named("修改公网设置"));
    await press(named("取消", "button", named("公网中继设置", '[role="dialog"]')));
    await press(named("继续生成二维码"));
    expect(onInvitation).toHaveBeenLastCalledWith("phone-new");
    expect(document.querySelector('[role="img"] svg')).toBeTruthy();
  });

  it("waits for a late relay, revokes a QR missing that relay and displays a fresh code only after retry", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const initial = endpoints.filter(e => e.route !== "relay");
    const view = devices([primary, relay]);
    const initialConnection = { ...connection(initial), discoverableRelays: [detected] };
    const wrongRelay = { ...endpoints[2]!, relayNodeId: "another-relay", relayNodeName: "Another VPS" };
    const onInvitation = vi.fn();
    const requests = mockHttp({
      "GET /api/mobile/connection": vi.fn().mockReturnValueOnce(initialConnection)
        .mockReturnValueOnce(connection(initial)).mockReturnValue(connection(endpoints)),
      "PUT /api/devices/relay/public-access": devices([primary, publicRelay]),
      "POST /api/mobile/invitations": vi.fn().mockReturnValueOnce(mobileInvitation("old", initial))
        .mockReturnValueOnce(mobileInvitation("trimmed", [...initial, wrongRelay])).mockReturnValueOnce(mobileInvitation("complete")),
      "DELETE /api/mobile/invitations/old": {},
      "DELETE /api/mobile/invitations/trimmed": {},
      "DELETE /api/mobile/invitations/complete": {},
    });
    await mount(<MobilePairingPanel view={view} onInvitation={onInvitation} onRefresh={vi.fn()} />);
    await press(named("启用「VPS」公网中继"));
    await submitSettings();
    expect(document.body.textContent).toContain("等待公网中继就绪");
    expect(document.querySelector('[role="img"]')).toBeNull();
    expect(requests.filter(r => r.key === "POST /api/mobile/invitations")).toHaveLength(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(document.querySelector('[data-slot="alert-root"]')?.textContent).toContain("新二维码未包含该中继");
    expect(requests.filter(r => r.key.startsWith("DELETE")).map(r => r.key)).toEqual([
      "DELETE /api/mobile/invitations/old", "DELETE /api/mobile/invitations/trimmed",
    ]);
    expect(document.querySelector('[role="img"]')).toBeNull();
    expect(onInvitation.mock.calls).toEqual([["phone-old"]]);
    await press(named("重试"));
    expect(document.querySelector('[role="img"] svg')).toBeTruthy();
    expect(onInvitation.mock.calls).toEqual([["phone-old"], ["phone-complete"]]);
  });
});

const directHost = { ...primary, publicAccess: enabled, publicAccessStatus: { state: "unverified_local" as const, effectiveOrigin: directUrl } };
const publicRelay = { ...relay, publicAccess: { ...enabled, allowRelay: true }, publicAccessStatus: { state: "ready" as const, effectiveOrigin: relayUrl } };

async function openAddressList() {
  const dialog = named("添加设备", '[role="dialog"]');
  const trigger = dialog.querySelector<HTMLElement>('button[aria-haspopup="listbox"]');
  expect(trigger).toBeTruthy();
  await press(trigger!);
  return named("主机地址", '[role="listbox"]');
}

function commandInvitation(url: string) {
  const pinned = url === directUrl || url === relayUrl;
  const input = { hubUrl: url, inviteToken: "offline-fixture-invitation-token", ...(pinned && { spkiSHA256: "a".repeat(64) }) };
  return { id: "computer", deviceId: "new-device", expiresAt: Date.now() + 600_000,
    ...formatDeviceInstallerInstructions(input),
    ...(pinned && { joinInstruction: formatDeviceChatInvitation({ ...input, hubId: "hub", hubName: primary.name }) }) };
}

function mockCommand(url: string) {
  return mockHttp({
    "POST /api/devices/invitations": commandInvitation(url),
    "DELETE /api/devices/invitations/computer": {},
  });
}

describe("add-device command addresses", () => {
  it.each([
    ["公网直连 · 主机 A · " + directUrl, directUrl],
    ["公网中继 · VPS · " + relayUrl, relayUrl],
  ])("selects %s and requests a command for that HTTPS origin", async (label, url) => {
    const view = devices([directHost, publicRelay]);
    const requests = mockCommand(url);
    await mount(<AddDeviceModal open view={view} onClose={vi.fn()} onRefresh={vi.fn()} />);
    const listbox = await openAddressList();
    expect(listbox.textContent).toContain(lanUrl);
    await press(named(label, '[role="option"]', listbox));
    await press(named("生成接入命令"));
    expect(requests).toEqual([{ key: "POST /api/devices/invitations", body: { hubUrl: url, requirePinned: true } }]);
    expect(named("设备接入命令", "pre").textContent).toBe(commandInvitation(url).command);
    const formats = named("添加设备", '[role="dialog"]').querySelectorAll<HTMLElement>('button[aria-haspopup="listbox"]');
    await press(Array.from(formats).find(button => button.textContent?.includes("macOS / Linux"))!);
    await press(named("已安装 Kulo", '[role="option"]', named("命令格式", '[role="listbox"]')));
    expect(named("设备接入命令", "pre").textContent).toBe(commandInvitation(url).joinInstruction);
    expect(requests).toHaveLength(1);
  });

  it("retires a managed address invitation when an older host omits its pinned join instruction", async () => {
    const requests = mockHttp({
      "POST /api/devices/invitations": { ...commandInvitation(relayUrl), joinInstruction: undefined },
      "DELETE /api/devices/invitations/computer": {},
    });
    await mount(<AddDeviceModal open view={devices([directHost, publicRelay])} onClose={vi.fn()} onRefresh={vi.fn()} />);
    await press(named("公网中继 · VPS · " + relayUrl, '[role="option"]', await openAddressList()));
    await press(named("生成接入命令"));
    expect(requests.at(-1)?.key).toBe("DELETE /api/devices/invitations/computer");
    expect(document.querySelector("pre")).toBeNull();
    expect(document.querySelector('[data-slot="alert-root"]')?.textContent).toContain("主机未返回钉扎邀请");
  });

  it("disables a withdrawn relay selection and validates a manually entered replacement", async () => {
    const manual = "https://manual.example:9443";
    const requests = mockCommand(manual);
    const render = (items: InterconnectedDevice[]) => mount(<AddDeviceModal open view={devices(items)} onClose={vi.fn()} onRefresh={vi.fn()} />);
    await render([directHost, publicRelay]);
    await press(named("公网中继 · VPS · " + relayUrl, '[role="option"]', await openAddressList()));
    const withdrawn = { ...publicRelay, publicAccessStatus: { ...publicRelay.publicAccessStatus, state: "unreachable" as const } };
    await render([directHost, withdrawn]);
    expect(named("生成接入命令").hasAttribute("disabled")).toBe(true);
    const choices = await openAddressList();
    expect(choices.textContent).not.toContain(relayUrl);
    await press(named("自定义地址", '[role="option"]', choices));
    await fill("主机地址", "https://localhost:9443");
    expect(named("生成接入命令").hasAttribute("disabled")).toBe(true);
    expect(document.querySelector('[data-slot="field-error"]')?.textContent).toMatch(/HTTP.*HTTPS/);
    await fill("主机地址", manual);
    await press(named("生成接入命令"));
    expect(requests).toEqual([{ key: "POST /api/devices/invitations", body: { hubUrl: manual } }]);
    expect(named("设备接入命令", "pre").textContent).toBe(commandInvitation(manual).command);
  });

  it("retains pinning on a manually typed managed origin when the relay disappears before submit", async () => {
    const typed = "https://RELAY.example:7790/";
    const requests = mockHttp({ "POST /api/devices/invitations": Response.json({ error: "此公网入口已撤销" }, { status: 409 }) });
    const render = (items: InterconnectedDevice[]) => mount(<AddDeviceModal open view={devices(items)} onClose={vi.fn()} onRefresh={vi.fn()} />);
    await render([directHost, publicRelay]);
    await press(named("自定义地址", '[role="option"]', await openAddressList()));
    await fill("主机地址", typed);
    await render([directHost]);
    await press(named("生成接入命令"));
    expect(requests).toEqual([{ key: "POST /api/devices/invitations", body: { hubUrl: typed, requirePinned: true } }]);
    expect(document.querySelector('[data-slot="alert-root"]')?.textContent).toContain("此公网入口已撤销");
    expect(document.querySelector("pre")).toBeNull();
  });
});

describe("offline push in mobile pairing", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  const configPath = "/api/mobile/push/config";
  const on = { ...offlinePushConfig, pushRelayEnabled: true };
  const mobileTab = () => named("手机扫码", '[role="tab"]');
  const commandTab = () => named("运行命令", '[role="tab"]');
  const toggle = () => find("启用离线推送", "label")?.querySelector<HTMLInputElement>('input[role="switch"]');

  function mockPairing(get: unknown, save?: unknown, extra: Record<string, unknown> = {}) {
    return mockHttp({
      ["GET " + configPath]: get,
      ...(save !== undefined && { ["PUT " + configPath]: save }),
      "GET /api/mobile/cloud/p2p/config": Response.json({ error: "not found" }, { status: 404 }),
      "GET /api/mobile/connection": connection(endpoints),
      "POST /api/mobile/invitations": mobileInvitation("qr"),
      "DELETE /api/mobile/invitations/qr": {},
      ...extra,
    });
  }
  function renderModal(open = true) {
    return mount(<AddDeviceModal open={open} view={devices([primary])} onClose={vi.fn()} onRefresh={vi.fn()} />);
  }
  async function updateConfig() {
    const { PUSH_CONFIG_UPDATED_EVENT } = await import("./apns-api");
    await act(async () => { window.dispatchEvent(new Event(PUSH_CONFIG_UPDATED_EVENT)); });
  }
  async function enablePush() {
    const input = toggle();
    expect(input?.checked).toBe(false);
    input!.checked = true;
    await press(input!);
  }
  async function watchDangerToast() {
    const { toast } = await import("@heroui/react");
    return vi.spyOn(toast, "danger").mockReturnValue("offline-push-toast");
  }

  it("reads only in the open mobile tab, applies the newest response and reflects revoked permission", async () => {
    let finishOldRead!: (config: ApnsPushConfigView) => void;
    const get = vi.fn().mockReturnValueOnce(offlinePushConfig)
      .mockImplementationOnce(() => new Promise(resolve => { finishOldRead = resolve; }))
      .mockReturnValueOnce(on)
      .mockReturnValueOnce({ ...on, canManageApnsCredentials: false })
      .mockReturnValue(offlinePushConfig);
    mockPairing(get);
    await renderModal();
    await updateConfig();
    expect(get).toHaveBeenCalledTimes(0);
    await press(mobileTab());
    expect(toggle()?.checked).toBe(false);
    await updateConfig();
    await updateConfig();
    expect(toggle()?.checked).toBe(true);
    await act(async () => { finishOldRead(offlinePushConfig); });
    expect(toggle()?.checked).toBe(true);
    await updateConfig();
    expect(toggle()).toBeUndefined();
    await press(commandTab());
    await updateConfig();
    expect(get).toHaveBeenCalledTimes(4);
    await press(mobileTab());
    expect(toggle()?.checked).toBe(false);
    await renderModal(false);
    await updateConfig();
    expect(get).toHaveBeenCalledTimes(5);
  });

  it("ignores remote notifications during a write and ignores a late read after the save", async () => {
    let finishRead!: (config: ApnsPushConfigView) => void;
    let finishSave!: (config: ApnsPushConfigView) => void;
    const get = vi.fn().mockReturnValueOnce(offlinePushConfig)
      .mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
    const calls = mockPairing(get, () => new Promise(resolve => { finishSave = resolve; }));
    await renderModal();
    await press(mobileTab());
    await updateConfig();
    await enablePush();
    expect(toggle()?.hasAttribute("disabled")).toBe(true);
    expect(calls.filter(call => call.key === "PUT " + configPath)).toEqual([
      { key: "PUT " + configPath, body: { pushRelayEnabled: true } },
    ]);
    await updateConfig();
    expect(get).toHaveBeenCalledTimes(2);
    await act(async () => { finishSave(on); });
    await act(async () => { finishRead(offlinePushConfig); });
    expect(toggle()?.hasAttribute("disabled")).toBe(false);
    expect(toggle()?.checked).toBe(true);
  });

  const readOnly = "当前连接为只读，请在主机上或通过安全的 HTTPS 连接管理离线推送。";
  const genericFailure = "离线推送设置保存失败。";
  it.each([
    [403, "apns_secure_transport_required", readOnly, true],
    [403, "device_owner_control_required", readOnly, true],
    [503, "connection_vault_key_missing", "请在主机上检查或解锁本地凭据库后重试。", false],
    [503, "cluster_handover_in_progress", "主机正在切换，请稍后重试。", false],
    [500, "device_owner_control_required", genericFailure, false],
    [500, "other_error", genericFailure, false],
  ] as const)("reports save failure %i %s and collapses only for read-only access", async (status, code, message, hidden) => {
    const danger = await watchDangerToast();
    mockPairing(offlinePushConfig, Response.json({ error: "server detail", code }, { status }));
    await renderModal();
    await press(mobileTab());
    await enablePush();
    expect(danger).toHaveBeenCalledExactlyOnceWith(message);
    if (hidden) expect(toggle()).toBeUndefined();
    else expect(toggle()?.checked).toBe(false);
  });

  it("suppresses forbidden and aborted reads, reports an initial server error and keeps background refresh quiet", async () => {
    const danger = await watchDangerToast();
    const failure = () => Response.json({ error: "unavailable" }, { status: 503 });
    const get = vi.fn().mockReturnValueOnce(Response.json({ code: "device_owner_control_required" }, { status: 403 }))
      .mockRejectedValueOnce(new DOMException("Request aborted", "AbortError")).mockImplementationOnce(failure)
      .mockReturnValueOnce(offlinePushConfig).mockImplementationOnce(failure);
    mockPairing(get);
    await renderModal();
    await press(mobileTab());
    expect(toggle()).toBeUndefined();
    await press(commandTab());
    await press(mobileTab());
    expect(danger).not.toHaveBeenCalled();
    await press(commandTab());
    await press(mobileTab());
    expect(danger).toHaveBeenCalledExactlyOnceWith("离线推送设置读取失败。");
    await updateConfig();
    await updateConfig();
    expect(toggle()?.checked).toBe(false);
    expect(danger).toHaveBeenCalledTimes(1);
  });

  it("shows the offline push shortcut when legacy direct credentials are disabled and hides it when direct push is enabled", async () => {
    const disabledLegacy: ApnsPushConfigView = { ...offlinePushConfig, configured: true, enabled: false, hasPrivateKey: true, source: "vault" };
    const enabledDirect: ApnsPushConfigView = { ...disabledLegacy, enabled: true, ready: true };
    const get = vi.fn().mockReturnValueOnce(disabledLegacy).mockReturnValueOnce(enabledDirect);
    mockPairing(get, { ...disabledLegacy, pushRelayEnabled: true });
    await renderModal();
    await press(mobileTab());
    expect(toggle()?.checked).toBe(false);
    await enablePush();
    expect(toggle()?.checked).toBe(true);
    await updateConfig();
    expect(toggle()).toBeUndefined();
  });

  it("shows both cloud P2P and offline push toggles in one compact group, saves P2P first then regenerates the QR code, and renders P2P route summary", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let p2pEnabled = false;
    const requests = mockHttp({
      ["GET " + configPath]: offlinePushConfig,
      "GET /api/mobile/cloud/p2p/config": () => ({ ...cloudP2pOffConfig, enabled: p2pEnabled }),
      "PUT /api/mobile/cloud/p2p/config": (body: { enabled: boolean }) => {
        p2pEnabled = body.enabled;
        return { ...cloudP2pOffConfig, enabled: p2pEnabled };
      },
      "GET /api/mobile/connection": () => ({
        ...connection(endpoints),
        cloudP2PPolicy: { enabled: p2pEnabled, signalOrigin: "https://signal.kulo.dev", hubGrantReady: false },
      }),
      "POST /api/mobile/invitations": vi.fn()
        .mockReturnValueOnce(mobileInvitation("qr-1"))
        .mockReturnValueOnce(mobileInvitation("qr-2")),
      "DELETE /api/mobile/invitations/qr-1": {},
      "DELETE /api/mobile/invitations/qr-2": {},
    });
    const onMobilePushSaved = vi.fn();
    await mount(<AddDeviceModal open view={devices([primary])} onClose={vi.fn()} onRefresh={vi.fn()} onMobilePushSaved={onMobilePushSaved} />);
    await press(mobileTab());

    const p2pToggle = () => find("启用远程直连（P2P）", "label")?.querySelector<HTMLInputElement>('input[role="switch"]');
    expect(p2pToggle()?.checked).toBe(false);
    expect(toggle()?.checked).toBe(false);
    expect(document.querySelectorAll(".kulo-compact-fields")).toHaveLength(1);

    p2pToggle()!.checked = true;
    await press(p2pToggle()!);
    expect(p2pToggle()?.checked).toBe(true);
    expect(onMobilePushSaved).toHaveBeenCalledTimes(1);
    expect(requests.filter((item) => item.key === "PUT /api/mobile/cloud/p2p/config")).toEqual([
      { key: "PUT /api/mobile/cloud/p2p/config", body: { enabled: true } },
    ]);
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    const inviteKeys = requests.map((item) => item.key).filter((key) =>
      key === "PUT /api/mobile/cloud/p2p/config" || key === "DELETE /api/mobile/invitations/qr-1" || key === "POST /api/mobile/invitations");
    expect(inviteKeys).toEqual([
      "POST /api/mobile/invitations",
      "PUT /api/mobile/cloud/p2p/config",
      "DELETE /api/mobile/invitations/qr-1",
      "POST /api/mobile/invitations",
    ]);
    expect(document.body.textContent).toContain("P2P 直连");
  });
});

describe("add-device SSH form", () => {
  it("lets the input method finish a composition before Enter can submit the SSH job", async () => {
    const connectionId = "connection-11111111-2222-3333-4444-555555555555";
    const calls = mockHttp({
      "GET /api/devices/ssh/jobs": { jobs: [] },
      "POST /api/devices/ssh/jobs": { job: { status: "succeeded", deviceId: "new-device" } },
    });
    await mount(<AddDeviceModal open view={devices([primary], { sshSupported: true })}
      connections={{ vault: { available: true }, requests: [], inputs: [], connections: [{
        id: connectionId, name: "Test host", kind: "ssh", host: "ssh.example", username: "test", hostFingerprint: "SHA256:fixture",
        status: "verified", hasCredential: true, secretFields: [], revision: 1, createdAt: 1, updatedAt: 1,
      }] }} onClose={vi.fn()} onRefresh={vi.fn()} />);
    await press(named("SSH 连接", '[role="tab"]'));
    const form = document.getElementById("kulo-device-ssh")!;
    await press(named("更多选项", "button", form));
    expectImeEnterGuard(field("工作目录"));
    expect(calls).toHaveLength(1);
    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(calls.at(-1)).toMatchObject({ key: "POST /api/devices/ssh/jobs", body: { connectionId } });
  });
});
