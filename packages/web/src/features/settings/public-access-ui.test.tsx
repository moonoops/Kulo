import { Buffer } from "node:buffer";
import { act } from "react";
import { formatDeviceChatInvitation, formatDeviceInstallerInstructions, type ApnsPushConfigView, type CloudP2pView, type DeviceInterconnectionView, type DiscoverableRelayCandidate, type InterconnectedDevice, type MobileInvitation, type MobileInvitationData, type PeerConnectionEndpoint, type PublicAccessRuntimeStatus } from "@kulo/protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { makeConnection, makeConnectionWorkspace, makeDevice, makeDeviceView } from "../../../test/helpers/fixtures";

const dom = createDomHarness();
let AddDeviceModal: typeof import("./add-device-modal").AddDeviceModal;
let MachinesModule: typeof import("./machines-module").MachinesModule;
let MobilePairingPanel: typeof import("./mobile-pairing-panel").MobilePairingPanel;
let PublicAccessModal: typeof import("./public-access-modal").PublicAccessModal;

beforeAll(async () => {
  await dom.setup();
  ({ AddDeviceModal } = await import("./add-device-modal"));
  ({ MachinesModule } = await import("./machines-module"));
  ({ MobilePairingPanel } = await import("./mobile-pairing-panel"));
  ({ PublicAccessModal } = await import("./public-access-modal"));
});
afterEach(() => dom.cleanup());
afterAll(() => dom.teardown());

const lanUrl = "http://192.168.1.10:7788";
const directUrl = "https://host.example:7790";
const relayUrl = "https://relay.example:7790";
const enabled = { enabled: true, port: 7790 };
const primary = makeDevice({ id: "host", name: "主机 A", kind: "local", rootDir: "/host" });
const relay = makeDevice({ id: "relay", name: "VPS", kind: "ssh", rootDir: "/relay", publicRelayCapable: true });
const detected: DiscoverableRelayCandidate = { deviceId: relay.id, name: relay.name, detectedPublicIps: ["203.0.113.8"], defaultPort: 7790 };
const directHost = { ...primary, publicAccess: enabled, publicAccessStatus: { state: "unverified_local" as const, effectiveOrigin: directUrl } };
const publicRelay = { ...relay, publicAccess: { ...enabled, allowRelay: true }, publicAccessStatus: { state: "ready" as const, effectiveOrigin: relayUrl } };
const devices = (items: InterconnectedDevice[], overrides: Partial<DeviceInterconnectionView> = {}) =>
  makeDeviceView(items, { hubId: "hub", hubName: primary.name, currentDeviceId: relay.id, canManageStandby: false, sshSupported: false, hubUrls: [lanUrl], ...overrides });

const offlinePushConfig: ApnsPushConfigView = { canManageApnsCredentials: true, contentPreview: "title", vaultAvailable: true, registeredDevices: [], pushRelayEnabled: false, relayPolicy: { enabled: false } };
const cloudP2pOffConfig: CloudP2pView = { enabled: false, signalOrigin: "https://signal.kulo.dev", canManageCloudP2p: true, hubGrantReady: false, vaultAvailable: true, roomEpoch: 1, pairedGrantCount: 0 };
const endpoints: PeerConnectionEndpoint[] = [
  { route: "lan", origin: lanUrl }, { route: "public", origin: directUrl, tlsPinned: true },
  { route: "relay", origin: relayUrl, relayNodeId: relay.id, relayNodeName: relay.name, tlsPinned: true },
  { route: "tailscale", origin: "https://100.64.0.10:7790" },
];
const connection = (candidates: PeerConnectionEndpoint[]) => ({ hubId: "hub", spkiSHA256: "a".repeat(64), candidates, tailscale: { mode: "system", state: "Running", loginAvailable: false } });
function mobileInvitation(id: string, candidates: PeerConnectionEndpoint[] = endpoints): MobileInvitation {
  const deviceId = `phone-${id}`;
  const expiresAt = Date.now() + 600_000;
  const data: MobileInvitationData = { kind: "kulo.mobile.invite", version: 2, hubId: "hub", hubName: primary.name, deviceId, expiresAt, invitationId: id, invitationToken: "test-token", spkiSHA256: "a".repeat(64), candidates };
  return { id, deviceId, expiresAt, qrValue: `kulo://pair?data=${Buffer.from(JSON.stringify(data)).toString("base64url")}` };
}
function commandInvitation(url: string) {
  const pinned = url === directUrl || url === relayUrl;
  const input = { hubUrl: url, inviteToken: "offline-fixture-invitation-token", ...(pinned && { spkiSHA256: "a".repeat(64) }) };
  return { id: "computer", deviceId: "new-device", expiresAt: Date.now() + 600_000, ...formatDeviceInstallerInstructions(input), ...(pinned && { joinInstruction: formatDeviceChatInvitation({ ...input, hubId: "hub", hubName: primary.name }) }) };
}
async function openDeviceActions(device: InterconnectedDevice) {
  const label = `${device.name}操作`;
  await dom.press(dom.named(label, "button", dom.named(device.name, '[role="listitem"]')));
  return dom.named(label, '[role="menu"]');
}
async function toggleSwitch(label: string) {
  const sw = dom.named(label, "label").querySelector<HTMLInputElement>('input[role="switch"]')!;
  sw.checked = true;
  await dom.press(sw);
}
function expectImeEnterGuard(input: HTMLElement) {
  for (const [isComposing, keyCode, prevented] of [[true, 13, true], [false, 229, true], [false, 13, false]] as const) {
    const enter = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "Enter", isComposing, keyCode });
    input.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(prevented);
  }
}

describe("PublicAccessModal", () => {
  it("exposes cluster demotion relay option, trims fields on PUT, and keeps standalone forms clean", async () => {
    const host = { ...primary, publicAccess: enabled };
    const view = devices([host, { ...relay, clusterRole: "standby" }]);
    const updated = { ...view, clusterEpoch: 2 };
    const saved = vi.fn();
    const requests = dom.mockHttp({ "PUT /api/devices/host/public-access": updated });
    await dom.mount(<PublicAccessModal device={host} view={view} onClose={vi.fn()} onSaved={saved} />);
    const adv = dom.named("高级设置");
    expect(adv.getAttribute("aria-expanded")).toBe("false");
    await dom.press(adv);
    await toggleSwitch("降级后允许中继");
    await dom.fill("公网地址或域名", "  testing.example  ");
    await dom.fill("监听端口", " 7791 ");
    await dom.fill("外部端口", " 9443 ");
    await dom.submitForm("保存");
    expect(requests).toEqual([expect.objectContaining({ key: "PUT /api/devices/host/public-access", body: { enabled: true, port: 7791, customHost: "testing.example", externalPort: 9443, allowRelay: true } })]);
    expect(saved).toHaveBeenCalledExactlyOnceWith(updated);

    await dom.unmount();
    const standalone = devices([primary, relay]);
    const reqs2 = dom.mockHttp({ "PUT /api/devices/relay/public-access": standalone });
    await dom.mount(<PublicAccessModal device={relay} view={standalone} candidate={detected} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(dom.find("高级设置", "button")).toBeUndefined();
    expect(dom.field("公网地址或域名").placeholder).toBe(detected.detectedPublicIps[0]);
    await dom.fill("公网地址或域名", "   ");
    await dom.fill("外部端口", "   ");
    await dom.submitForm("保存");
    expect(reqs2[0]?.body).toEqual({ enabled: true, port: 7790, allowRelay: true });
  });

  it("verifies saved endpoints, preserves standby direct settings, and keeps draft on PUT failure", async () => {
    const host = { ...primary, publicAccess: enabled, publicAccessStatus: { state: "unverified_local" as const } };
    dom.mockHttp({ "POST /api/devices/host/public-access/verify": vi.fn().mockReturnValueOnce(Response.json({ error: "测试测点离线" }, { status: 503 })).mockReturnValueOnce({ state: "ready", effectiveOrigin: directUrl }) });
    await dom.mount(<PublicAccessModal device={host} view={devices([host])} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(document.querySelector('[role="status"]')?.textContent).toBe("公网待实测");
    await dom.press(dom.named("重新检测"));
    const alert = document.querySelector('[role="alert"][data-slot="alert-root"]')!;
    expect(alert.textContent).toContain("测试测点离线");
    await dom.press(dom.named("重试", "button", alert));
    expect(document.querySelector('[role="status"]')?.textContent).toBe("公网直连");

    await dom.unmount();
    const standby = { ...relay, clusterRole: "standby" as const, publicAccess: { ...enabled, allowRelay: false, externalPort: 9443 } };
    const standbyView = devices([primary, standby]);
    const reqs = dom.mockHttp({ "PUT /api/devices/relay/public-access": standbyView });
    await dom.mount(<PublicAccessModal device={standby} view={standbyView} onClose={vi.fn()} onSaved={vi.fn()} />);
    await dom.submitForm("保存");
    expect(reqs[0]?.body).toEqual(standby.publicAccess);

    await dom.unmount();
    let finish!: (v: Response) => void;
    const onSaved = vi.fn();
    const onClose = vi.fn();
    dom.mockHttp({ "PUT /api/devices/relay/public-access": vi.fn().mockReturnValueOnce(new Promise<Response>((r) => { finish = r; })).mockReturnValueOnce(standbyView) });
    await dom.mount(<PublicAccessModal device={relay} view={standbyView} candidate={detected} onClose={onClose} onSaved={onSaved} />);
    await dom.fill("公网地址或域名", "  relay.example  ");
    const submit = dom.named("保存");
    await dom.submitForm("保存");
    expect(submit.hasAttribute("data-pending")).toBe(true);
    await act(async () => finish(Response.json({ error: "端口已被占用" }, { status: 409 })));
    expect(dom.field("公网地址或域名").value).toBe("  relay.example  ");
    expect(onClose).not.toHaveBeenCalled();
    await dom.press(dom.named("重试", "button", document.querySelector('[role="alert"]')!));
    expect(onSaved).toHaveBeenCalledExactlyOnceWith(standbyView);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("device cards and public access management", () => {
  it("guards IME Enter on rename and refreshes push settings after add-device close and device removal", async () => {
    const phone = makeDevice({ id: "phone", name: "iPhone", kind: "reverse-ws", deviceKind: "ios", rootDir: "" });
    let view = devices([primary], { currentDeviceId: primary.id, canManageHub: undefined });
    let pushOn = false;
    const reqs = dom.mockHttp({
      "GET /api/devices": () => view, "GET /api/mobile/push/config": () => ({ ...offlinePushConfig, pushRelayEnabled: pushOn }),
      "GET /api/mobile/cloud/p2p/config": () => cloudP2pOffConfig, "GET /api/push/channels": { canManagePushCredentials: true, vaultAvailable: true, channels: [] },
      "DELETE /api/devices/phone": () => { view = { ...view, devices: [primary] }; },
    });
    await dom.mount(<MachinesModule envs={[]} />);
    await dom.press(dom.named("重命名", '[role="menuitem"]', await openDeviceActions(primary)));
    expectImeEnterGuard(dom.field("主机名称"));
    await dom.press(dom.named("取消"));

    const pushSwitch = () => document.querySelector<HTMLInputElement>('input[type="checkbox"][aria-label="离线推送"]');
    expect(pushSwitch()?.checked).toBe(false);
    await dom.press(dom.named("添加设备"));
    view = { ...view, devices: [primary, phone] };
    pushOn = true;
    await dom.press(dom.named("关闭添加设备"));
    expect(pushSwitch()?.checked).toBe(true);
    await dom.press(dom.named("移除设备", '[role="menuitem"]', await openDeviceActions(phone)));
    await dom.press(dom.named("移除设备", "button", document.querySelector('[role="alertdialog"]')!));
    expect(reqs.filter((r) => r.key === "GET /api/mobile/push/config")).toHaveLength(3);
  });

  it("renders status chips, hides offline relay details on card, enforces permissions, and preserves port pair grid", async () => {
    const cases: [InterconnectedDevice, PublicAccessRuntimeStatus["state"], string, string][] = [
      [primary, "ready", "公网直连", "success"], [relay, "ready", "公网中继", "success"],
      [relay, "unverified_local", "公网待实测", "warning"], [relay, "starting", "公网检查中", "default"], [relay, "unreachable", "公网不可达", "danger"],
    ];
    const cards = cases.map(([d, state], i) => ({ ...d, id: d.id + i, name: d.name + i, publicAccess: enabled, publicAccessStatus: { state, error: "请检查映射端口" } }));
    const offline = { ...relay, status: "offline" as const, publicAccess: { ...enabled, allowRelay: true }, publicAccessStatus: { state: "unreachable" as const, error: "节点当前离线。" } };
    dom.mockHttp({ "GET /api/devices": devices([...cards, offline], { currentDeviceId: primary.id, canManageHub: false }) });
    await dom.mount(<MachinesModule envs={[]} />);
    cases.forEach(([, state, label, color], i) => {
      const card = dom.named(cards[i]!.name, '[role="listitem"]');
      expect(dom.named(label, '[data-slot="chip"]', card).classList.contains(`chip--${color}`)).toBe(true);
      expect(card.textContent?.includes("请检查映射端口")).toBe(state === "unreachable");
    });
    expect(Array.from(dom.named(offline.name, '[role="listitem"]').querySelectorAll('[data-slot="chip"]'), (c) => c.textContent?.trim())).toEqual(["离线"]);
    const offMenu = await openDeviceActions(offline);
    expect(offMenu.textContent).not.toContain("移除设备");
    await dom.press(dom.named("公网中继设置", '[role="menuitem"]', offMenu));
    const dialog = dom.named("公网中继设置", '[role="dialog"]');
    const ports = dialog.querySelector(".kulo-form-grid.kulo-form-grid--pair");
    expect([ports?.contains(dom.field("监听端口")), ports?.contains(dom.field("外部端口"))]).toEqual([true, true]);
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain("节点当前离线。");
  });
});

describe("mobile pairing routes and cloud toggles", () => {
  it("revokes old QR before replacing on quick relay setup, handles unreachable relay and late trimmed QR", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const initial = endpoints.filter((e) => e.route !== "relay");
    const onInvitation = vi.fn();
    let released!: () => void;
    const rev = new Promise<void>((r) => { released = r; });
    const reqs = dom.mockHttp({
      "GET /api/mobile/connection": vi.fn().mockReturnValueOnce({ ...connection(initial), discoverableRelays: [detected] }).mockReturnValueOnce(connection(initial)).mockReturnValue(connection(endpoints)),
      "PUT /api/devices/relay/public-access": devices([primary, publicRelay]),
      "POST /api/mobile/invitations": vi.fn().mockReturnValueOnce(mobileInvitation("old", initial)).mockReturnValueOnce(mobileInvitation("trimmed", [...initial, { ...endpoints[2]!, relayNodeId: "another", relayNodeName: "Other" }])).mockReturnValueOnce(mobileInvitation("complete")),
      "DELETE /api/mobile/invitations/old": () => rev, "DELETE /api/mobile/invitations/trimmed": {}, "DELETE /api/mobile/invitations/complete": {},
    });
    await dom.mount(<MobilePairingPanel view={devices([primary, relay])} onInvitation={onInvitation} onRefresh={vi.fn()} />);
    expect(document.body.textContent).toContain("局域网 · 公网直连 · Tailscale");
    await dom.press(dom.named("启用「VPS」公网中继"));
    await dom.submitForm("保存");
    expect(document.body.textContent).toContain("等待公网中继就绪");
    await act(async () => {
      released();
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(document.querySelector('[data-slot="alert-root"]')?.textContent).toContain("新二维码未包含该中继");
    await dom.press(dom.named("重试"));
    expect(onInvitation).toHaveBeenLastCalledWith("phone-complete");
    expect(reqs.filter((r) => r.key.startsWith("DELETE")).map((r) => r.key)).toEqual(["DELETE /api/mobile/invitations/old", "DELETE /api/mobile/invitations/trimmed"]);
  });

  it("handles cloud P2P + offline push toggles, race guards, read-only collapse, and QR refresh", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let p2pOn = false;
    const danger = vi.spyOn((await import("@heroui/react")).toast, "danger").mockReturnValue("toast-id");
    const pushGet = vi.fn().mockReturnValueOnce(offlinePushConfig).mockReturnValueOnce({ ...offlinePushConfig, canManageApnsCredentials: false });
    const reqs = dom.mockHttp({
      "GET /api/mobile/push/config": pushGet, "PUT /api/mobile/push/config": Response.json({ code: "apns_secure_transport_required", error: "ro" }, { status: 403 }),
      "GET /api/mobile/cloud/p2p/config": () => ({ ...cloudP2pOffConfig, enabled: p2pOn }),
      "PUT /api/mobile/cloud/p2p/config": (b?: Record<string, unknown>) => {
        p2pOn = Boolean(b?.enabled);
        return { ...cloudP2pOffConfig, enabled: p2pOn };
      },
      "GET /api/mobile/connection": () => ({ ...connection(endpoints), cloudP2PPolicy: { enabled: p2pOn, signalOrigin: "https://signal.kulo.dev", hubGrantReady: false } }),
      "POST /api/mobile/invitations": vi.fn().mockReturnValueOnce(mobileInvitation("qr-1")).mockReturnValueOnce(mobileInvitation("qr-2")),
      "DELETE /api/mobile/invitations/qr-1": {}, "DELETE /api/mobile/invitations/qr-2": {},
    });
    const onMobilePushSaved = vi.fn();
    await dom.mount(<AddDeviceModal open view={devices([primary])} onClose={vi.fn()} onRefresh={vi.fn()} onMobilePushSaved={onMobilePushSaved} />);
    expect(pushGet).not.toHaveBeenCalled();
    await dom.press(dom.named("手机扫码", '[role="tab"]'));
    expect(document.querySelectorAll(".kulo-compact-fields")).toHaveLength(1);
    await toggleSwitch("启用远程直连（P2P）");
    expect(onMobilePushSaved).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(reqs.some((r) => r.key === "DELETE /api/mobile/invitations/qr-1")).toBe(true);
    expect(document.body.textContent).toContain("P2P 直连");
    await toggleSwitch("启用离线推送");
    expect(danger).toHaveBeenCalledWith("当前连接为只读，请在主机上或通过安全的 HTTPS 连接管理离线推送。");
    expect(dom.find("启用离线推送", "label")).toBeUndefined();
    danger.mockRestore();
  });
});

describe("add-device command addresses and SSH form", () => {
  it("pins managed addresses, switches command format, validates manual URL, and guards SSH IME Enter", async () => {
    const reqs = dom.mockHttp({ "POST /api/devices/invitations": commandInvitation(relayUrl), "DELETE /api/devices/invitations/computer": {} });
    await dom.mount(<AddDeviceModal open view={devices([directHost, publicRelay])} onClose={vi.fn()} onRefresh={vi.fn()} />);
    await dom.press(dom.named("添加设备", '[role="dialog"]').querySelector<HTMLElement>('button[aria-haspopup="listbox"]')!);
    await dom.press(dom.named(`公网中继 · VPS · ${relayUrl}`, '[role="option"]', dom.named("主机地址", '[role="listbox"]')));
    await dom.press(dom.named("生成接入命令"));
    expect(reqs).toEqual([expect.objectContaining({ key: "POST /api/devices/invitations", body: { hubUrl: relayUrl, requirePinned: true } })]);
    const formats = dom.named("添加设备", '[role="dialog"]').querySelectorAll<HTMLElement>('button[aria-haspopup="listbox"]');
    await dom.press(Array.from(formats).find((b) => b.textContent?.includes("macOS / Linux"))!);
    await dom.press(dom.named("已安装 Kulo", '[role="option"]', dom.named("命令格式", '[role="listbox"]')));
    expect(dom.named("设备接入命令", "pre").textContent).toBe(commandInvitation(relayUrl).joinInstruction);

    await dom.unmount();
    const connId = "connection-11111111-2222-3333-4444-555555555555";
    const sshCalls = dom.mockHttp({ "GET /api/devices/ssh/jobs": { jobs: [] }, "POST /api/devices/ssh/jobs": { job: { status: "succeeded", deviceId: "new-device" } } });
    await dom.mount(
      <AddDeviceModal open view={devices([primary], { sshSupported: true })} onClose={vi.fn()} onRefresh={vi.fn()}
        connections={makeConnectionWorkspace({ connections: [makeConnection({ id: connId, name: "Test host", kind: "ssh", host: "ssh.example", username: "test", hostFingerprint: "SHA256:fixture", status: "verified", secretFields: [] })] })} />,
    );
    await dom.press(dom.named("SSH 连接", '[role="tab"]'));
    const form = document.getElementById("kulo-device-ssh")!;
    await dom.press(dom.named("更多选项", "button", form));
    expectImeEnterGuard(dom.field("工作目录"));
    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(sshCalls.at(-1)).toMatchObject({ key: "POST /api/devices/ssh/jobs", body: { connectionId: connId } });
  });
});
