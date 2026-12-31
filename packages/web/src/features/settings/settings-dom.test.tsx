import { Buffer } from "node:buffer";
import { act } from "react";
import * as P from "@kulo/protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDomHarness, type MockHttpReply } from "../../../test/helpers/dom-harness";
import { eq, makeConnection, makeConnectionWorkspace, makeDevice, makeDeviceView, makeEnvNode, makeSettings, makeTopic, mo } from "../../../test/helpers/fixtures";
import { setLanguage } from "../../kulo-i18n";
import { deferred } from "../../../test/helpers/react-harness";

const dom = createDomHarness();
const { click, expectImeEnterGuard, field, fill, find, mockHttp, mount, named, press, q, qa, submitForm, toggleInput, toggleSwitch, unmount } = dom;
let AddDeviceModal: typeof import("./add-device-modal").AddDeviceModal;
let CredentialConfigModal: typeof import("./connection-followup").CredentialConfigModal;
let MachinesModule: typeof import("./machines-module").MachinesModule;
let MemorySettingsPanel: typeof import("./builtin-memory-section").MemorySettingsPanel;
let MobilePairingPanel: typeof import("./mobile-pairing-panel").MobilePairingPanel;
let PublicAccessModal: typeof import("./public-access-modal").PublicAccessModal;
let PushChannelsSection: typeof import("./push-channels-section").PushChannelsSection;
let DataTable: typeof import("../genui/data-views").DataTable;
let deviceApi: typeof import("./device-api").deviceApi;

beforeAll(async () => {
  await dom.setup();
  ({ AddDeviceModal } = await import("./add-device-modal"));
  ({ CredentialConfigModal } = await import("./connection-followup"));
  ({ MachinesModule } = await import("./machines-module"));
  ({ MemorySettingsPanel } = await import("./builtin-memory-section"));
  ({ MobilePairingPanel } = await import("./mobile-pairing-panel"));
  ({ PublicAccessModal } = await import("./public-access-modal"));
  ({ PushChannelsSection } = await import("./push-channels-section"));
  ({ DataTable } = await import("../genui/data-views"));
  ({ deviceApi } = await import("./device-api"));
});
afterEach(async () => {
  setLanguage("zh-CN");
  await dom.cleanup();
});
afterAll(() => dom.teardown());

const lan = "http://192.168.1.10:7788", direct = "https://host.example:7790", relayUrl = "https://relay.example:7790";
const secureLan = "https://192.168.1.10:7789";
const pubOn = { enabled: true, port: 7790 };
const primary = makeDevice({ id: "host", name: "主机 A", kind: "local", rootDir: "/host" });
const relay = makeDevice({ id: "relay", name: "VPS", kind: "ssh", rootDir: "/relay", publicRelayCapable: true });
const detected: P.DiscoverableRelayCandidate = {
  deviceId: relay.id, name: relay.name, detectedPublicIps: ["203.0.113.8"], defaultPort: 7790,
};
const directHost = {
  ...primary, publicAccess: pubOn, publicAccessStatus: { state: "unverified_local" as const, effectiveOrigin: direct },
};
const publicRelay = {
  ...relay, publicAccess: { ...pubOn, allowRelay: true },
  publicAccessStatus: { state: "ready" as const, effectiveOrigin: relayUrl },
};
const devices = (items: P.InterconnectedDevice[], o: Partial<P.DeviceInterconnectionView> = {}) =>
  makeDeviceView(items, {
    hubId: "hub", hubName: primary.name, currentDeviceId: relay.id, canManageStandby: false, sshSupported: false, hubUrls: [lan], ...o,
  });
const offlinePush: P.ApnsPushConfigView = {
  canManageApnsCredentials: true, contentPreview: "title", vaultAvailable: true,
  registeredDevices: [], pushRelayEnabled: false, relayPolicy: { enabled: false },
};
const p2pOff: P.CloudP2pView = {
  enabled: false, signalOrigin: "https://signal.kulo.dev", canManageCloudP2p: true,
  hubGrantReady: false, vaultAvailable: true, roomEpoch: 1, pairedGrantCount: 0,
};
const endpoints: P.PeerConnectionEndpoint[] = [
  { route: "lan", origin: lan },
  { route: "public", origin: direct, tlsPinned: true },
  { route: "relay", origin: relayUrl, relayNodeId: relay.id, relayNodeName: relay.name, tlsPinned: true },
  { route: "tailscale", origin: "https://100.64.0.10:7790" },
];
const connView = (candidates: P.PeerConnectionEndpoint[]) => ({
  hubId: "hub", spkiSHA256: "a".repeat(64), candidates,
  tailscale: { mode: "system", state: "Running", loginAvailable: false },
});
const dlg = () => q('[role="dialog"]'), adlg = () => q('[role="alertdialog"]');
const statusTxt = (r?: ParentNode) => q('[role="status"]', r).textContent;
const alertEl = (r?: ParentNode) => q('[role="alert"]', r);
const hasBody = (s: string) => expect(document.body.textContent).toContain(s);
const seq = (...r: unknown[]) => r.reduce<ReturnType<typeof vi.fn>>((f, v) => f.mockReturnValueOnce(v), vi.fn());
const paUrl = (id: string) => `PUT /api/devices/${id}/public-access`;
const invUrl = (id: string) => `DELETE /api/mobile/invitations/${id}`;

function mobileInvite(id: string, candidates: P.PeerConnectionEndpoint[] = endpoints): P.MobileInvitation {
  const deviceId = `phone-${id}`, expiresAt = Date.now() + 600_000;
  const data: P.MobileInvitationData = {
    kind: "kulo.mobile.invite", version: 2, hubId: "hub", hubName: primary.name,
    deviceId, expiresAt, invitationId: id, invitationToken: "test-token", spkiSHA256: "a".repeat(64), candidates,
  };
  return {
    id, deviceId, expiresAt,
    qrValue: `kulo://pair?data=${Buffer.from(JSON.stringify(data)).toString("base64url")}`,
  };
}

function cmdInvite(url: string, pinned = url === direct || url === relayUrl || url === secureLan) {
  const input = {
    hubUrl: url, inviteToken: "offline-fixture-invitation-token", ...(pinned && { spkiSHA256: "a".repeat(64) }),
  };
  return {
    id: "computer", deviceId: "new-device", expiresAt: Date.now() + 600_000,
    ...P.formatDeviceInstallerInstructions(input),
    ...(pinned && { joinInstruction: P.formatDeviceChatInvitation({ ...input, hubId: "hub", hubName: primary.name }) }),
  };
}

async function inspectDevice(d: P.InterconnectedDevice) {
  const label = "查看" + d.name + "详情";
  if (find(label, "button")) await click(label);
  return named("设备详情", '[role="region"]');
}
async function openActions(d: P.InterconnectedDevice) {
  await click(d.name + "操作", "button", await inspectDevice(d));
  return named(`${d.name}操作`, '[role="menu"]');
}

describe("PublicAccessModal & device management DOM", () => {
  it("cluster demotion relay, PUT trim, standalone forms", async () => {
    const host = { ...primary, publicAccess: pubOn };
    const view = devices([host, { ...relay, clusterRole: "standby" }]);
    const updated = { ...view, clusterEpoch: 2 };
    const saved = vi.fn(), reqs = mockHttp({ [paUrl("host")]: updated });
    await mount(<PublicAccessModal device={host} view={view} onClose={vi.fn()} onSaved={saved} />);
    const adv = named("高级设置");
    expect(adv.getAttribute("aria-expanded")).toBe("false");
    await press(adv);
    await toggleSwitch("降级后允许中继");
    await fill("公网地址或域名", "  testing.example  ");
    await fill("监听端口", " 7791 ");
    await fill("外部端口", " 9443 ");
    await submitForm("保存");
    eq(reqs, [expect.objectContaining({
      key: paUrl("host"),
      body: { enabled: true, port: 7791, customHost: "testing.example", externalPort: 9443, allowRelay: true },
    })]);
    expect(saved).toHaveBeenCalledExactlyOnceWith(updated);

    await unmount();
    const standalone = devices([primary, relay]), reqs2 = mockHttp({ [paUrl("relay")]: standalone });
    await mount(<PublicAccessModal device={relay} view={standalone} candidate={detected} onClose={vi.fn()} onSaved={vi.fn()} />);
    const standAdv = named("高级设置");
    expect(standAdv.getAttribute("aria-expanded")).toBe("false");
    await press(standAdv);
    expect(field("公网地址或域名").placeholder).toBe(detected.detectedPublicIps[0]);
    await fill("公网地址或域名", "   ");
    await fill("外部端口", "   ");
    await submitForm("保存");
    eq(reqs2[0]?.body, { enabled: true, port: 7790, allowRelay: true });
  });

  it("verifies endpoints, keeps standby settings and draft on PUT error", async () => {
    const host = { ...primary, publicAccess: pubOn, publicAccessStatus: { state: "unverified_local" as const } };
    mockHttp({
      "POST /api/devices/host/public-access/verify": seq(
        Response.json({ error: "测试测点离线" }, { status: 503 }),
        { state: "ready", effectiveOrigin: direct },
      ),
    });
    await mount(<PublicAccessModal device={host} view={devices([host])} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(statusTxt()).toBe("公网待实测");
    await click("重新检测");
    const alert = q('[role="alert"][data-slot="alert-root"]');
    expect(alert.textContent).toContain("测试测点离线");
    await click("重试", "button", alert);
    expect(statusTxt()).toBe("公网直连");

    await unmount();
    const standby = {
      ...relay, clusterRole: "standby" as const, publicAccess: { ...pubOn, allowRelay: false, externalPort: 9443 },
    };
    const standbyView = devices([primary, standby]), reqs = mockHttp({ [paUrl("relay")]: standbyView });
    await mount(<PublicAccessModal device={standby} view={standbyView} onClose={vi.fn()} onSaved={vi.fn()} />);
    await submitForm("保存");
    eq(reqs[0]?.body, standby.publicAccess);

    await unmount();
    let finish!: (v: Response) => void;
    const onSaved = vi.fn(), onClose = vi.fn();
    mockHttp({ [paUrl("relay")]: seq(new Promise<Response>((r) => { finish = r; }), standbyView) });
    await mount(<PublicAccessModal device={relay} view={standbyView} candidate={detected} onClose={onClose} onSaved={onSaved} />);
    await press(named("高级设置"));
    await fill("公网地址或域名", "  relay.example  ");
    const submit = named("保存");
    await submitForm("保存");
    expect(submit.hasAttribute("data-pending")).toBe(true);
    await act(async () => finish(Response.json({ error: "端口已被占用" }, { status: 409 })));
    expect(field("公网地址或域名").value).toBe("  relay.example  ");
    expect(onClose).not.toHaveBeenCalled();
    await click("重试", "button", alertEl());
    expect(onSaved).toHaveBeenCalledExactlyOnceWith(standbyView);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("IME Enter rename guard and push refresh on modal close/removal", async () => {
    const phone = makeDevice({ id: "phone", name: "iPhone", kind: "reverse-ws", deviceKind: "ios", rootDir: "" });
    let view = devices([primary], { currentDeviceId: primary.id, canManageHub: undefined }), pushOn = false;
    const reqs = mockHttp({
      "GET /api/devices": () => view,
      "GET /api/mobile/connection": () => connView(endpoints),
      "POST /api/mobile/invitations": () => mobileInvite("qr-m"),
      [invUrl("qr-m")]: {},
      "GET /api/mobile/push/config": () => ({ ...offlinePush, pushRelayEnabled: pushOn }),
      "GET /api/mobile/cloud/p2p/config": () => p2pOff,
      "GET /api/push/channels": { canManagePushCredentials: true, vaultAvailable: true, channels: [] },
      "DELETE /api/devices/phone": () => { view = { ...view, devices: [primary] }; },
    });
    await mount(<MachinesModule envs={[]} />);
    await click("重命名", '[role="menuitem"]', await openActions(primary));
    expectImeEnterGuard(field("主机名称"));
    await click("取消");

    const pushSwitch = () => document.querySelector<HTMLInputElement>('input[type="checkbox"][aria-label="离线推送"]');
    expect(pushSwitch()?.checked).toBe(false);
    await click("添加设备");
    view = { ...view, devices: [primary, phone] };
    pushOn = true;
    await click("关闭添加设备");
    expect(pushSwitch()?.checked).toBe(true);
    await click("移除设备", '[role="menuitem"]', await openActions(phone));
    await click("移除设备", "button", adlg());
    expect(reqs.filter((r) => r.key === "GET /api/mobile/push/config").length).toBeGreaterThanOrEqual(4);
  });

  it("status chips, offline relay hiding, permissions, port pair grid", async () => {
    const cases: [P.InterconnectedDevice, P.PublicAccessRuntimeStatus["state"], string, string][] = [
      [primary, "ready", "公网直连", "success"], [relay, "ready", "公网中继", "success"],
      [relay, "unverified_local", "公网待实测", "warning"], [relay, "starting", "公网检查中", "default"],
      [relay, "unreachable", "公网不可达", "danger"],
    ];
    const cards = cases.map(([d, state], i) => ({
      ...d, id: d.id + i, name: d.name + i, publicAccess: pubOn, publicAccessStatus: { state, error: "请检查映射端口" },
    }));
    const offline = {
      ...relay, status: "offline" as const, publicAccess: { ...pubOn, allowRelay: true },
      publicAccessStatus: { state: "unreachable" as const, error: "节点当前离线。" },
    };
    mockHttp({ "GET /api/devices": devices([...cards, offline], { currentDeviceId: primary.id, canManageHub: false }) });
    await mount(<MachinesModule envs={[]} />);
    for (const [i, [, state, label, color]] of cases.entries()) {
      const card = await inspectDevice(cards[i]!);
      expect(named(label, '[data-slot="chip"]', card).classList.contains(`chip--${color}`)).toBe(true);
      expect(card.textContent?.includes("请检查映射端口")).toBe(state === "unreachable");
    }
    const offlineDetails = await inspectDevice(offline);
    expect(offlineDetails.textContent).toContain("离线");
    expect(qa('[data-slot="chip"]', offlineDetails)).toHaveLength(0);
    const offMenu = await openActions(offline);
    expect(offMenu.textContent).not.toContain("移除设备");
    await click("公网中继设置", '[role="menuitem"]', offMenu);
    const dialog = named("公网中继设置", '[role="dialog"]'), ports = q(".kulo-form-grid.kulo-form-grid--pair", dialog);
    eq([ports.contains(field("监听端口")), ports.contains(field("外部端口"))], [true, true]);
    expect(alertEl(dialog).textContent).toContain("节点当前离线。");
  });

  it("hides relay nag when remote route exists; enables relay in one click when LAN-only", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const lanOnly = [endpoints[0]!, endpoints[3]!], onInvitation = vi.fn();
    let released!: () => void;
    const rev = new Promise<void>((r) => { released = r; });

    // When a remote route (public / relay / P2P) is already active, suppress redundant relay suggestion.
    mockHttp({
      "GET /api/mobile/connection": { ...connView(endpoints), discoverableRelays: [detected] },
      "POST /api/mobile/invitations": mobileInvite("has-remote"),
      [invUrl("has-remote")]: {},
    });
    await mount(<MobilePairingPanel view={devices([primary, relay])} onInvitation={onInvitation} onRefresh={vi.fn()} />);
    expect(find("启用「VPS」公网中继", "button")).toBeUndefined();
    await unmount();

    // When LAN-only, offer 1-click relay enable (no manual PublicAccessModal form required).
    const reqs = mockHttp({
      "GET /api/mobile/connection": seq({ ...connView(lanOnly), discoverableRelays: [detected] }, connView(lanOnly))
        .mockReturnValue(connView(endpoints)),
      [paUrl("relay")]: devices([primary, publicRelay]),
      "POST /api/mobile/invitations": seq(
        mobileInvite("old", lanOnly),
        mobileInvite("trimmed", [...lanOnly, { ...endpoints[2]!, relayNodeId: "another", relayNodeName: "Other" }]),
        mobileInvite("complete"),
      ),
      [invUrl("old")]: () => rev, [invUrl("trimmed")]: {}, [invUrl("complete")]: {},
    });
    await mount(<MobilePairingPanel view={devices([primary, relay])} onInvitation={onInvitation} onRefresh={vi.fn()} />);
    hasBody("局域网 · Tailscale");
    await click("启用「VPS」公网中继");
    expect(reqs.some((r) => r.key === paUrl("relay"))).toBe(true);
    hasBody("等待公网中继就绪");
    await act(async () => {
      released();
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(q('[data-slot="alert-root"]').textContent).toContain("新二维码未包含该中继");
    await click("重试");
    expect(onInvitation).toHaveBeenLastCalledWith("phone-complete");
    eq(reqs.filter((r) => r.key.startsWith("DELETE")).map((r) => r.key), [invUrl("old"), invUrl("trimmed")]);
  });

  it("defaults to QR scan with immediate P2P/push toggles, race guards, read-only collapse, QR refresh", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let p2pOn = false;
    const danger = vi.spyOn((await import("@heroui/react")).toast, "danger").mockReturnValue("toast-id");
    const pushGet = seq(offlinePush, { ...offlinePush, canManageApnsCredentials: false });
    const reqs = mockHttp({
      "GET /api/mobile/push/config": pushGet,
      "PUT /api/mobile/push/config": Response.json({ code: "apns_secure_transport_required", error: "ro" }, { status: 403 }),
      "GET /api/mobile/cloud/p2p/config": () => ({ ...p2pOff, enabled: p2pOn }),
      "PUT /api/mobile/cloud/p2p/config": (b?: Record<string, unknown>) => {
        p2pOn = Boolean(b?.enabled);
        return { ...p2pOff, enabled: p2pOn };
      },
      "GET /api/mobile/connection": () => ({
        ...connView(endpoints), cloudP2PPolicy: { enabled: p2pOn, signalOrigin: "https://signal.kulo.dev", hubGrantReady: false },
      }),
      "POST /api/mobile/invitations": seq(mobileInvite("qr-1"), mobileInvite("qr-2")),
      [invUrl("qr-1")]: {}, [invUrl("qr-2")]: {},
    });
    const onMobilePushSaved = vi.fn();
    await mount(<AddDeviceModal open view={devices([primary])} onClose={vi.fn()} onRefresh={vi.fn()} onMobilePushSaved={onMobilePushSaved} />);
    expect(named("手机扫码", '[role="tab"]').getAttribute("aria-selected")).toBe("true");
    expect(pushGet).toHaveBeenCalledTimes(1);
    expect(qa(".kulo-compact-fields")).toHaveLength(1);
    await toggleSwitch("启用远程直连（P2P）");
    expect(onMobilePushSaved).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(reqs.some((r) => r.key === invUrl("qr-1"))).toBe(true);
    hasBody("P2P 直连");
    await toggleSwitch("启用离线推送");
    expect(danger).toHaveBeenCalledWith("当前连接为只读，请在主机上或通过安全的 HTTPS 连接管理离线推送。");
    expect(find("启用离线推送", "label")).toBeUndefined();
    danger.mockRestore();
  });

  it("rejects unpinned LAN invitations from older hosts and regenerates a compact invitation", async () => {
    const issue = seq(cmdInvite(secureLan, false), cmdInvite(secureLan));
    const reqs = mockHttp({
      "GET /api/mobile/connection": () => connView(endpoints),
      "GET /api/mobile/push/config": () => offlinePush,
      "GET /api/mobile/cloud/p2p/config": () => p2pOff,
      "POST /api/mobile/invitations": () => mobileInvite("qr-lan"),
      [invUrl("qr-lan")]: {},
      "POST /api/devices/invitations": issue,
      "DELETE /api/devices/invitations/computer": {},
    });
    await mount(<AddDeviceModal open view={devices([primary], { hubUrls: [secureLan, lan] })} onClose={vi.fn()} onRefresh={vi.fn()} />);
    await click("运行命令", '[role="tab"]');
    mo(reqs.find((r) => r.key === "POST /api/devices/invitations")?.body, { hubUrl: secureLan, requirePinned: true });
    expect(alertEl(dlg()).textContent).toContain("缺少主机公钥指纹");
    expect(find("复制命令", "button")).toBeUndefined();
    expect(reqs.some((r) => r.key === "DELETE /api/devices/invitations/computer")).toBe(true);
    await click("生成接入命令", "button", dlg());
    expect(named("设备接入命令", "pre").textContent).toBe(cmdInvite(secureLan).joinInstruction);
    await press(qa('button[aria-haspopup="listbox"]', dlg()).find((b) => b.textContent?.includes("已安装 Kulo"))!);
    await click("Windows PowerShell", '[role="option"]', named("命令格式", '[role="listbox"]'));
    expect(named("设备接入命令", "pre").textContent).toBe(cmdInvite(secureLan).windowsCommand);
  });

  it("auto-generates command, pins address in More options, and picks local ~/.ssh hosts with inline trust & auth fallback", async () => {
    const mobileMocks = {
      "GET /api/mobile/connection": () => connView(endpoints),
      "GET /api/mobile/push/config": () => ({ ...offlinePush, pushRelayEnabled: true }),
      "GET /api/mobile/cloud/p2p/config": () => ({ ...p2pOff, enabled: true }),
      "POST /api/mobile/invitations": () => mobileInvite("qr-c"),
      [invUrl("qr-c")]: {},
    };
    const reqs = mockHttp({
      ...mobileMocks,
      "POST /api/devices/invitations": (b?: Record<string, unknown>) => cmdInvite(b?.hubUrl === lan && b.requirePinned ? secureLan : String(b?.hubUrl ?? lan)),
      "DELETE /api/devices/invitations/computer": {},
    });
    await mount(<AddDeviceModal open view={devices([directHost, publicRelay])} onClose={vi.fn()} onRefresh={vi.fn()} />);
    await click("运行命令", '[role="tab"]');
    mo(reqs.find((r) => r.key === "POST /api/devices/invitations")?.body, { hubUrl: lan, requirePinned: true });
    expect(named("设备接入命令", "pre").textContent).toBe(cmdInvite(secureLan).joinInstruction);
    expect(dlg().textContent).toContain(secureLan);
    await click("更多选项", "button", dlg());
    const selects = qa('button[aria-haspopup="listbox"]', named("添加设备", '[role="dialog"]'));
    await press(selects.find((b) => b.textContent?.includes("192.168.1.10"))!);
    await click(`公网中继 · VPS · ${relayUrl}`, '[role="option"]', named("主机地址", '[role="listbox"]'));
    expect(reqs.some((r) => r.key === "POST /api/devices/invitations" && (r.body as Record<string, unknown>)?.hubUrl === relayUrl && (r.body as Record<string, unknown>)?.requirePinned === true)).toBe(true);
    const formats = qa('button[aria-haspopup="listbox"]', named("添加设备", '[role="dialog"]'));
    await press(formats.find((b) => b.textContent?.includes("macOS / Linux"))!);
    await click("已安装 Kulo", '[role="option"]', named("命令格式", '[role="listbox"]'));
    expect(named("设备接入命令", "pre").textContent).toBe(cmdInvite(relayUrl).joinInstruction);

    // Switching back to QR tab stays enabled and revokes unused command invite cleanly.
    await click("手机扫码", '[role="tab"]');
    expect(reqs.some((r) => r.key === "DELETE /api/devices/invitations/computer")).toBe(true);

    // SSH tab: local ~/.ssh/config host picker + inline host key trust + auth fallback + saved credential IME guard.
    await unmount();
    const connId = "connection-11111111-2222-3333-4444-555555555555";
    const localHosts: P.LocalSshConfigHost[] = [
      { alias: "work-box", hostname: "192.0.2.60", user: "ops", port: 46222, hasIdentityAgent: true },
      { alias: "used-box", hostname: "192.0.2.61", user: "root", port: 22, alreadyDeviceId: "dev-1", alreadyDeviceName: "Used Box" },
    ];
    const openCreds = vi.fn();
    const sshCalls = mockHttp({
      ...mobileMocks,
      "GET /api/devices/ssh/jobs": { jobs: [] },
      "GET /api/devices/ssh/local-hosts": { sshSupported: true, hosts: localHosts },
      "POST /api/devices/ssh/local-hosts/scan": { alias: "work-box", hostname: "192.0.2.60", port: 46222, fingerprint: "ssh-ed25519 SHA256:freshkey" },
      "POST /api/devices/ssh/local-hosts/trust": { alias: "work-box", hostname: "192.0.2.60", port: 46222, fingerprint: "ssh-ed25519 SHA256:freshkey" },
      "POST /api/devices/ssh/jobs": seq(
        { job: { jobId: "sshjob-1", sshConfigHost: "work-box", status: "failed", stage: "probing", startedAt: 1, updatedAt: 2, errorCode: "connection_host_untrusted", error: "首次连接" } },
        { job: { jobId: "sshjob-2", sshConfigHost: "work-box", status: "failed", stage: "probing", startedAt: 1, updatedAt: 2, errorCode: "connection_auth_failed", error: "免密登录失败" } },
      ),
    });
    await mount(
      <AddDeviceModal open view={devices([primary], { sshSupported: true })} onClose={vi.fn()} onRefresh={vi.fn()}
        onOpenSshCredentials={openCreds}
        connections={makeConnectionWorkspace({ connections: [makeConnection({
          id: connId, name: "Saved host", kind: "ssh", host: "ssh.example", username: "test",
          hostFingerprint: "SHA256:fixture", status: "verified", secretFields: [],
        })] })} />,
    );
    eq(qa('[role="tab"]', dlg()).map((el) => el.textContent?.trim()), ["手机扫码", "SSH 连接", "运行命令"]);
    await click("SSH 连接", '[role="tab"]');
    hasBody("work-box");
    hasBody("used-box");
    hasBody("Saved host");
    const form = document.getElementById("kulo-device-ssh")!;
    await click("更多选项", "button", form);
    expectImeEnterGuard(field("工作目录"));
    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(sshCalls.some((c) => c.key === "POST /api/devices/ssh/jobs" && (c.body as Record<string, unknown>)?.sshConfigHost === "work-box")).toBe(true);
    hasBody("ssh-ed25519 SHA256:freshkey");
    await click("信任指纹并连接", "button", dlg());
    expect(sshCalls.some((c) => c.key === "POST /api/devices/ssh/local-hosts/trust")).toBe(true);
    hasBody("免密登录失败");
    await click("为「work-box」填写密码或私钥", "button", dlg());
    expect(openCreds).toHaveBeenCalledWith("create", { name: "work-box", host: "192.0.2.60", port: 46222, username: "ops" });

    // CredentialConfigModal: multi-device ~/.ssh host picker, switching, save+verify, manual disclosure, and edit summary.
    await unmount();
    const hubEnv = makeEnvNode({
      id: "hub-mac", name: "Hub Mac", kind: "local", online: true, platform: "darwin", arch: "arm64",
      rootDir: "/tmp/hub", executionKind: "pi-env", capabilities: [P.DEVICE_SSH_CONFIG_CAPABILITY],
    });
    const remoteEnv = makeEnvNode({
      id: "peer-linux", name: "Linux Box", kind: "reverse-ws", online: true, platform: "linux", arch: "x64",
      rootDir: "/tmp/linux", executionKind: "pi-env", capabilities: [P.DEVICE_SSH_CONFIG_CAPABILITY],
    });
    const offlineEnv = makeEnvNode({
      id: "peer-off", name: "Offline Mac", kind: "reverse-ws", online: false, platform: "darwin", arch: "arm64",
      rootDir: "/tmp/off", executionKind: "pi-env", capabilities: [P.DEVICE_SSH_CONFIG_CAPABILITY],
    });
    const savedDeviceSsh = makeConnection({
      id: connId, name: "prod-web", kind: "ssh", sshDeviceId: "peer-linux", sshConfigHost: "prod-web",
      deviceId: "peer-linux", deviceName: "Linux Box", host: "192.0.2.90", port: 2222, username: "deploy",
      hasCredential: false, secretFields: [], status: "saved",
    });
    const credCalls = mockHttp({
      "GET /api/connections/ssh-hosts?envId=hub-mac": { envId: "hub-mac", deviceName: "Hub Mac", sshSupported: true, hosts: localHosts },
      "GET /api/connections/ssh-hosts?envId=peer-linux": {
        envId: "peer-linux", deviceName: "Linux Box", sshSupported: true,
        hosts: [{ alias: "prod-web", hostname: "192.0.2.90", user: "deploy", port: 2222, hasIdentityAgent: true }],
      },
      "POST /api/connections": { connection: savedDeviceSsh },
      [`POST /api/connections/${connId}/test`]: { connection: { ...savedDeviceSsh, status: "verified" } },
    });
    await mount(
      <CredentialConfigModal open mode="create" initialKind="ssh" envs={[hubEnv, remoteEnv, offlineEnv]} localEnvId="hub-mac" currentDeviceId="hub-mac"
        connected available localHost sshSupported onSaved={vi.fn()} onClose={vi.fn()} />,
    );
    hasBody("work-box");
    await press(qa('[role="option"]', named("SSH 主机列表", '[role="listbox"]')).find((el) => el.textContent?.includes("work-box"))!);
    eq(field("名称", dlg()).value, "work-box");
    const devSelect = qa('button[aria-haspopup="listbox"]', dlg()).find((b) => b.textContent?.includes("Hub Mac"))!;
    await press(devSelect);
    await press(qa('[role="option"]', named("设备", '[role="listbox"]')).find((el) => el.textContent?.includes("Linux Box"))!);
    eq(field("名称", dlg()).value, "");
    hasBody("prod-web");
    await press(qa('[role="option"]', named("SSH 主机列表", '[role="listbox"]')).find((el) => el.textContent?.includes("prod-web"))!);
    eq(field("名称", dlg()).value, "prod-web");
    // Expand manual disclosure preserves host/port/username and lets user enter password/key.
    await click("手动填写主机与密码/私钥", "button", dlg());
    eq([field("服务器地址", dlg()).value, field("端口", dlg()).value, field("用户名", dlg()).value],
      ["192.0.2.90", "2222", "deploy"]);
    // Collapse manual disclosure preserves the selected host so saving works without re-picking.
    await click("手动填写主机与密码/私钥", "button", dlg());
    expect(qa('[role="option"]', named("SSH 主机列表", '[role="listbox"]')).find((el) => el.textContent?.includes("prod-web"))?.getAttribute("aria-selected")).toBe("true");
    await submitForm("保存并连接");
    const post = credCalls.find((c) => c.key === "POST /api/connections");
    expect(post?.body).toMatchObject({ kind: "ssh", sshDeviceId: "peer-linux", sshConfigHost: "prod-web", name: "prod-web" });
    expect((post?.body as Record<string, unknown>)?.secrets).toBeUndefined();
    hasBody("连接已就绪");

    // Edit mode for device-config SSH shows device + host summary without password fields.
    await unmount();
    await mount(
      <CredentialConfigModal open mode="edit" existing={savedDeviceSsh} envs={[hubEnv, remoteEnv, offlineEnv]} localEnvId="hub-mac" currentDeviceId="hub-mac"
        connected available={false} localHost sshSupported onSaved={vi.fn()} onClose={vi.fn()} />,
    );
    hasBody("Linux Box");
    hasBody("prod-web · deploy@192.0.2.90:2222");
    expect(qa('input[type="password"]', dlg())).toHaveLength(0);
  });
});

describe("SSH device source picker", () => {
  const peer = makeDevice({ id: "peer", kind: "reverse-ws", name: "Laptop" });
  const mobile = makeDevice({ id: "phone", kind: "reverse-ws", name: "Phone", deviceKind: "ios" });
  const bound = makeDevice({ id: "used", kind: "ssh", name: "Bound", sshConfigHost: "shared" });
  const view = devices([primary, peer, mobile, bound], { role: "joined", currentDeviceId: peer.id, sshSupported: true });
  const saved = makeConnection({ kind: "ssh", name: "Hub server", host: "example.org", username: "dev", hostFingerprint: "fixture", status: "verified" });
  const connections = makeConnectionWorkspace({ connections: [
    saved, makeConnection({ id: "connection-0000000000000000", kind: "ssh", name: "Reference", sshDeviceId: peer.id, sshConfigHost: "shared", hasCredential: false }),
  ] });
  const props = { view, connections, open: true, onRefresh: vi.fn(), onClose: vi.fn() };
  const localPath = "GET /api/devices/ssh/local-hosts", peerPath = localPath + "?sshSourceDeviceId=peer";
  const host = { alias: "shared", hostname: "192.0.2.64", port: 22, user: "dev" };
  const peerHosts = { sshSupported: true, sshSourceDeviceId: peer.id, hosts: [host, { ...host, alias: "other", user: "ops" }] };
  const routes = {
    "GET /api/mobile/connection": () => connView(endpoints),
    "GET /api/mobile/push/config": () => offlinePush,
    "GET /api/mobile/cloud/p2p/config": () => p2pOff,
    "POST /api/mobile/invitations": () => mobileInvite("ssh"), [invUrl("ssh")]: {},
    "GET /api/devices/ssh/jobs": { jobs: [] },
    [peerPath]: peerHosts, [localPath]: { sshSupported: true, hosts: [{ ...host, hostname: "192.0.2.83" }] },
  };
  const input = () => q<HTMLInputElement>('#kulo-device-ssh input[type="search"]');
  const search = (term: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), term);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
  const trigger = () => q<HTMLButtonElement>('#kulo-device-ssh button[aria-haspopup="listbox"]');
  const selected = () => q('[aria-selected="true"]', named("SSH 主机列表", '[role="listbox"]'));
  const pickSource = async (name: string) => {
    await press(trigger());
    const choices = named("凭据来源", '[role="listbox"]');
    expect(choices.textContent).not.toContain(mobile.name);
    await press(qa('[role="option"]', choices).find(b => b.textContent?.includes(name))!);
  };
  const open = async () => {
    await mount(<AddDeviceModal {...props} />);
    await click("SSH 连接", '[role="tab"]');
  };
  it("defaults to the invoking computer, scopes duplicate aliases, search and selection, and returns to the verified Hub credential", async () => {
    const calls = mockHttp({ ...routes, "POST /api/devices/ssh/jobs": seq(
      { job: { sshSourceDeviceId: peer.id, status: "cancelled" } }, { job: { status: "cancelled" } },
    ) });
    await open();
    expect(calls.filter(c => c.key.startsWith(localPath)).map(c => c.key)).toEqual([peerPath]);
    expect(trigger().textContent).toContain("本机");
    expect(selected().textContent).toContain(host.hostname);
    expect(dlg().textContent).not.toContain(saved.name);
    await search("dev@192.0.2");
    expect(selected().textContent).toContain(host.alias);
    await search("OPS");
    expect(named("添加设备").hasAttribute("disabled")).toBe(true);
    hasBody("other");
    await search("192.0.2.64");
    await press(qa('[role="option"]', dlg()).find(b => b.textContent?.includes("other"))!);
    await submitForm("添加设备");
    expect(calls.find(c => c.key === "POST /api/devices/ssh/jobs")?.body).toMatchObject({ sshSourceDeviceId: peer.id, sshConfigHost: "other" });
    await pickSource(primary.name);
    expect(input().value).toBe("");
    expect(trigger().textContent).toContain("Hub");
    hasBody("已接入");
    hasBody(saved.name);
    expect(dlg().textContent).not.toContain("Reference");
    expect(named("添加设备").hasAttribute("disabled")).toBe(true);
    await search("no-result");
    await mount(<AddDeviceModal {...props} verifiedHubCredential={saved} />);
    expect(input().value).toBe("");
    expect(selected().textContent).toContain(saved.name);
    await submitForm("添加设备");
    expect(calls.filter(c => c.key === "POST /api/devices/ssh/jobs").at(-1)?.body).toEqual({ connectionId: saved.id, commandId: expect.any(String) });
    await pickSource(peer.name);
    expect(selected()).toBeNull();
    expect(named("添加设备").hasAttribute("disabled")).toBe(true);
  });

  it("does not display a stale response or accept Hub results as a peer on older versions, then recovers from offline", async () => {
    const late = deferred<typeof peerHosts>();
    mockHttp({ ...routes, [peerPath]: seq(late.promise, routes[localPath], peerHosts) });
    await open();
    await pickSource(primary.name);
    await act(async () => late.resolve(peerHosts));
    expect(dlg().textContent).not.toContain(host.hostname);
    await pickSource(peer.name);
    hasBody("更新 Hub");
    expect(dlg().textContent).not.toContain("192.0.2.83");
    await mount(<AddDeviceModal {...props} view={{ ...view, devices: [primary, { ...peer, status: "offline" }] }} />);
    hasBody("设备离线");
    await mount(<AddDeviceModal {...props} />);
    hasBody(host.hostname);
  });

  it("keeps host fingerprint confirmation and retry bound to the selected source", async () => {
    const data = { ...host, fingerprint: "fixture" };
    const target = { sshSourceDeviceId: peer.id, sshConfigHost: host.alias };
    const calls = mockHttp({
      ...routes,
      "POST /api/devices/ssh/jobs": seq(
        { job: { ...target, status: "failed", errorCode: "connection_host_untrusted" } },
        { job: { ...target, status: "cancelled" } },
      ),
      "POST /api/devices/ssh/local-hosts/scan": data,
      "POST /api/devices/ssh/local-hosts/trust": data,
    });
    await open();
    await submitForm("添加设备");
    await click("信任指纹并连接");
    const ssh = calls.filter(c => c.key.startsWith("POST /api/devices/ssh/"));
    expect(ssh.map(c => c.body)).toEqual([expect.objectContaining(target), { alias: host.alias, sshSourceDeviceId: peer.id },
      { alias: host.alias, sshSourceDeviceId: peer.id, fingerprint: data.fingerprint }, expect.objectContaining(target)]);
  });

  it("restores an active peer job from the Hub and keeps polling until cancellation is acknowledged", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const run = {
      jobId: "sshjob-active", sshSourceDeviceId: peer.id, sshConfigHost: host.alias, name: "Lab", rootDir: "/work",
      status: "running", stage: "opening-tunnel", startedAt: Date.now(), updatedAt: Date.now(),
    };
    const calls = mockHttp({
      ...routes, "GET /api/devices/ssh/jobs": { jobs: [run] },
      "POST /api/devices/ssh/jobs/sshjob-active/cancel": { job: { ...run, status: "cancelling" } },
      "GET /api/devices/ssh/jobs/sshjob-active": { job: { ...run, status: "cancelled" } },
    });
    await mount(<AddDeviceModal {...props} view={{ ...view, role: "hub", currentDeviceId: primary.id }} />);
    expect(trigger().textContent).toContain(peer.name);
    expect(trigger().hasAttribute("disabled")).toBe(true);
    expect(selected().textContent).toContain(host.hostname);
    await click("取消安装");
    hasBody("正在取消安装");
    await act(async () => { await vi.advanceTimersByTimeAsync(1_250); });
    expect(trigger().hasAttribute("disabled")).toBe(false);
    expect(calls.some(c => c.key === "GET /api/devices/ssh/jobs/sshjob-active")).toBe(true);
    await click("更多选项");
    expect(field("工作目录").value).toEqual("/work");
  });

  it("recovers unsupported, empty, and failed discovery without selecting another alias on refresh", async () => {
    mockHttp({ ...routes, [peerPath]: seq(
      { ...peerHosts, sshSupported: false, unsupportedReason: "upgrade_required" },
      { ...peerHosts, hosts: [] }, Response.json({ error: "读取失败" }, { status: 502 }),
      peerHosts, { ...peerHosts, hosts: peerHosts.hosts.slice(1) },
    ) });
    await open();
    hasBody("请更新该设备上的 Kulo");
    expect(named("添加设备").hasAttribute("disabled")).toBe(true);
    await click("刷新主机");
    hasBody("未检测到 ~/.ssh");
    await click("刷新主机");
    hasBody("读取失败");
    await click("刷新主机");
    expect(selected().textContent).toContain(host.alias);
    await click("刷新主机");
    expect(selected()).toBeNull();
    expect(named("添加设备").hasAttribute("disabled")).toBe(true);
  });
});

describe("external push channel settings DOM", () => {
  const base = "/api/push/channels", accepted = { ok: true, status: 204 }, barkKey = "B".repeat(22);
  const policy = { enabled: true, triggerMode: "fallback_when_no_apns", contentPreview: null, categories: null } as const;
  const webhook: P.PushChannelView = {
    ...policy, id: "hook-01", name: "回执通知", type: "webhook",
    endpointSummary: "https://hooks.example", ready: true, hasSigningSecret: true, hasAuthHeader: true,
  };
  const bark: P.PushChannelView = {
    ...policy, id: "bark-01", name: "随身通知", type: "bark",
    endpointSummary: "https://api.day.app", ready: true, hasDeviceKey: true, hasBarkEncryptKey: true,
  };
  const fail = (code: string, status: number) => Response.json({ code, error: "Untranslated server detail" }, { status });

  async function start(initial: P.PushChannelView[] | Response = [], writes: Record<string, MockHttpReply> = {}, canManage = true) {
    await unmount();
    const calls = mockHttp({
      [`GET ${base}`]: () => initial instanceof Response
        ? initial.clone() : { canManagePushCredentials: canManage, vaultAvailable: true, channels: initial },
      ...writes,
    }, { requireNoRedirect: true });
    await mount(<PushChannelsSection />);
    return calls;
  }

  const selectBtn = (name: string) => {
    const label = named(name, 'label, [data-slot="label"]', dlg());
    return qa('button[aria-haspopup="listbox"]', dlg())
      .find((el) => el.getAttribute("aria-labelledby")?.split(" ").includes(label.id))!;
  };
  const choose = async (name: string, value: string) => {
    await press(selectBtn(name));
    await click(value, '[role="option"]');
  };
  const openAdv = async () => {
    const b = named("高级选项", "button", dlg());
    expect(b.getAttribute("aria-expanded")).toBe("false");
    await press(b);
    expect(b.getAttribute("aria-expanded")).toBe("true");
  };

  it.each([
    ["Bark URL", `https://api.day.app/${barkKey}/Sample/Message`, "Bark", "api.day.app",
      { type: "bark", serverOrigin: "https://api.day.app", deviceKey: barkKey }],
    ["bare Bark key", barkKey, "Bark", "api.day.app",
      { type: "bark", serverOrigin: "https://api.day.app", deviceKey: barkKey }],
    ["ntfy URL", "https://ntfy.sh/work-updates", "ntfy", "ntfy.sh",
      { type: "ntfy", serverOrigin: "https://ntfy.sh", topic: "work-updates" }],
    ["webhook URL", "https://hooks.example/api/hooks/sample", "Webhook", "hooks.example",
      { type: "webhook", url: "https://hooks.example/api/hooks/sample" }],
  ] as const)("detects %s, previews, confirms dirty discard", async (_l, raw, typeLabel, host, target) => {
    const calls = await start([], { [`POST ${base}/test-preview`]: () => accepted });
    await click("添加");
    await fill("推送地址", raw, dlg());
    expect(selectBtn("类型").textContent).toContain(typeLabel);
    expect(field("名称", dlg()).value).toBe(host);
    await click("测试", "button", dlg());
    eq(P.PushChannelCreateRequestSchema.parse(calls[1]?.body), { ...policy, ...target, name: host });
    expect(statusTxt(dlg())).toContain("204");
    await click("关闭", "button", dlg());
    const discard = adlg();
    expect(discard.textContent).toContain("放弃未保存的更改");
    await click("继续编辑", "button", discard);
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    await click("取消", "button", dlg());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("localizes recovery errors & validates ntfy auth/categories", async () => {
    await start([bark], { [`PATCH ${base}/${bark.id}`]: () => fail("connection_vault_key_missing", 503) });
    await click(`编辑 ${bark.name}`);
    await fill("名称", "改名草稿", dlg());
    await submitForm("保存");
    expect(alertEl(dlg()).textContent).toContain("本地凭据库");
    await act(async () => setLanguage("en"));
    await submitForm("Save");
    expect(alertEl(dlg()).textContent).toContain("credential vault");
    await act(async () => setLanguage("zh-CN"));

    const calls = await start([], {
      [`POST ${base}/test-preview`]: seq({ ok: false, code: "outbound_blocked" }).mockReturnValue(accepted),
    });
    await click("添加");
    eq(
      qa('[data-slot="label"]', dlg()).filter((l) => !l.closest('[data-slot="disclosure"]')).map((l) => l.textContent),
      ["推送地址", "类型", "名称"],
    );
    await fill("推送地址", "https://notify.example/desk", dlg());
    await choose("类型", "ntfy");
    await fill("名称", "桌面通知", dlg());
    await openAdv();
    await toggleInput(q<HTMLInputElement>('input[role="switch"]', dlg()));
    await choose("锁屏通知预览", "仅标题");
    await choose("认证方式", "用户名和密码");
    await fill("用户名", "user", dlg());
    await fill("密码", "pass", dlg());
    const boxes = qa<HTMLInputElement>('input[type="checkbox"]:not([role="switch"])', dlg());
    eq(boxes.map((b) => b.value).sort(), [...P.ApnsPushCategorySchema.options].sort());
    await toggleInput(boxes.find((b) => b.value === "reply_completed")!);
    await click("测试", "button", dlg());
    expect(alertEl(dlg()).textContent).toContain("安全策略拦截");
    await click("测试", "button", dlg());
    expect(statusTxt(dlg())).toContain("204");
    mo(P.PushChannelCreateRequestSchema.parse(calls.at(-1)?.body), {
      type: "ntfy", name: "桌面通知", triggerMode: "always_offline", contentPreview: "title",
    });
  });

  it("webhook secret create/rotation, draft preservation, 403 read-only", async () => {
    const path = `${base}/${webhook.id}`;
    const calls = await start([webhook], {
      [`POST ${base}`]: () => ({ channel: { ...webhook, id: "hook-02", name: "hooks.example" }, signingSecret: "created-secret" }),
      [`POST ${path}/rotate-secret`]: () => ({ channel: webhook, signingSecret: "rotated-secret" }),
      [`PATCH ${path}`]: () => Response.json({ code: "apns_secure_transport_required", error: "ro" }, { status: 403 }),
    });
    await click("添加");
    await fill("推送地址", "https://hooks.example/work/fixture", dlg());
    await submitForm("保存");
    expect(q("code").textContent).toBe("created-secret");
    await click("复制");
    eq(dom.clipboardWrites, ["created-secret"]);
    await click("关闭");

    await click(`编辑 ${webhook.name}`);
    await fill("名称", "回执草稿", dlg());
    await openAdv();
    await click("轮换签名密钥");
    const panel = q('[role="region"][aria-label*="签名密钥"]');
    eq([dlg().contains(panel), q("code", panel).textContent], [true, "rotated-secret"]);
    await submitForm("保存");
    expect(calls.at(-1)?.route).toBe(`PATCH ${path}`);
    hasBody("只读");
    expect(qa('section button, [role="switch"], [role="dialog"], [role="region"][aria-label*="签名密钥"]')).toHaveLength(0);
  });

  it("tests/toggles/deletes rows, clears Bark key, read-only & owner-denied", async () => {
    const path = `${base}/${bark.id}`;
    const calls = await start([bark, webhook], {
      [`POST ${path}/test`]: seq({ ok: false, code: "http_error", status: 503 }).mockReturnValue(accepted),
      [`PATCH ${path}`]: (b?: Record<string, unknown>) => ({ channel: { ...bark, ...(b as Partial<P.PushChannelView>) } }),
      [`DELETE ${path}`]: seq(fail("connection_vault_corrupt", 503), { ok: true }),
    });
    eq(qa('[role="columnheader"]').map((c) => c.textContent?.trim()), ["名称", "类型", "状态", "操作"]);
    await click(`测试 ${bark.name}`);
    expect(named(`测试 ${bark.name}`).closest("tr")?.textContent).toContain("异常");
    await click(`测试 ${bark.name}`);
    expect(statusTxt(named(`测试 ${bark.name}`).closest("tr")!)).toContain("204");
    await toggleInput(named(`启用 ${bark.name}`, 'input[role="switch"]') as HTMLInputElement);
    eq(calls.at(-1)?.body, { enabled: false });

    await click(`编辑 ${bark.name}`);
    await openAdv();
    await toggleInput(q<HTMLInputElement>('input[type="checkbox"]', named("清除已保存的加密密钥", "label", dlg())));
    await submitForm("保存");
    eq(calls.at(-1)?.body, { type: "bark", barkEncryptKey: null });

    await click(`删除 ${bark.name}`);
    const confirm = adlg();
    await click("删除", "button", confirm);
    expect(alertEl(confirm).classList.contains("alert--danger")).toBe(true);
    await click("删除", "button", confirm);
    expect(q("tbody").textContent).not.toContain(bark.name);

    await start([{ ...bark, ready: false }], {}, false);
    hasBody("只读");
    expect(qa('section button, section [role="switch"]')).toHaveLength(0);

    await start(Response.json({ code: "device_owner_control_required", error: "Owner" }, { status: 403 }));
    expect(document.querySelector("section")).toBeNull();
  });
});

describe("MemorySettingsPanel DOM", () => {
  it("keeps migrated chat choices scoped to the authorized folder and shows the current parent title", async () => {
    const { MemoryHistoryRow } = await import("./memory-history-row");
    const topics = [makeTopic({ id: "group", title: "新话题" }), makeTopic({
      id: "item", title: "旧会话", projectId: "folderA", collaboration: { kind: "item", revision: 1, members: ["kulo"], parentId: "group" },
    })];
    const history = { revision: "v1", enabled: true, topics: [
      { topicId: "item", title: "旧会话", archived: true, included: false, projectId: "folderA", projectName: "报价资料" },
      { topicId: "other", title: "日常聊天", archived: false, included: true },
    ] };
    const requests = mockHttp({ "GET /api/builtin-memory/history": history, "POST /api/builtin-memory/history": history });
    await mount(<MemoryHistoryRow disabled={false} topics={topics} />);
    await click("选择旧对话");
    hasBody("新话题 › 旧会话 · 目录 报价资料 · 已归档");
    expect(dlg().textContent).not.toMatch(/项目|folderA/);
    await click("全部");
    await click("目录 报价资料", '[role="option"]');
    expect(dlg().textContent).not.toContain("日常聊天");
    await toggleInput(q('input[type="checkbox"]', dlg()));
    await click("保存选择");
    expect(requests.at(-1)?.body).toEqual({ revision: "v1", action: "select", topicIds: ["other", "item"] });
  });

  it("mounts MemorySettingsPanel with pending initial requests", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise(() => {}));
    try {
      await mount(<MemorySettingsPanel />);
      hasBody("启用记忆");
      await unmount();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("guards JoinDeviceModal Cmd+Enter and DataTable SearchField Enter against IME keyCode 229", async () => {
    const view = devices([primary], { role: "hub", canSwitchRole: true, currentDeviceId: primary.id });
    mockHttp({
      "GET /api/devices": view,
      "GET /api/mobile/push/config": offlinePush,
      "GET /api/mobile/cloud/p2p/config": p2pOff,
      "GET /api/push/channels": { canManagePushCredentials: true, vaultAvailable: true, channels: [] },
    });
    const joinSpy = vi.spyOn(deviceApi, "join").mockResolvedValue(undefined as never);
    try {
      await mount(<MachinesModule envs={[]} entryIntent={{ id: "j1", module: "machines", intent: "join-device" }} />);
      const cmdField = q<HTMLTextAreaElement>("textarea", named("接入现有主机", '[role="dialog"]'));
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
          cmdField, "curl -fsSL 'http://192.168.1.10:7788/connect/install.sh' | sh",
        );
        cmdField.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => {
        cmdField.dispatchEvent(Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), {
          key: "Enter", metaKey: true, keyCode: 229, isComposing: false,
        }));
      });
      expect(joinSpy).not.toHaveBeenCalled();

      await act(async () => {
        cmdField.dispatchEvent(Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), {
          key: "Enter", metaKey: true, keyCode: 13, isComposing: false,
        }));
      });
      expect(joinSpy).toHaveBeenCalledTimes(1);
      await unmount();
    } finally {
      joinSpy.mockRestore();
    }

    const rows = Array.from({ length: 9 }, (_, i) => ({ id: `r${i}`, name: `Row ${i}` }));
    await mount(<DataTable columns={[{ key: "name", label: "名称" }]} rows={rows} />);
    const filterInput = q('input[placeholder="筛选"]');
    let imeEv!: Event;
    await act(async () => {
      imeEv = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), {
        key: "Enter", keyCode: 229, isComposing: false,
      });
      filterInput.dispatchEvent(imeEv);
    });
    expect(imeEv.defaultPrevented).toBe(false);

    let plainEv!: Event;
    await act(async () => {
      plainEv = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), {
        key: "Enter", keyCode: 13, isComposing: false,
      });
      filterInput.dispatchEvent(plainEv);
    });
    expect(plainEv.defaultPrevented).toBe(true);
  });

  it("supports independent public relay and voice edge toggles on remote devices and excludes voice-edge-only nodes from invitations", async () => {
    const { deviceInvitationAddresses } = await import("./device-api");
    const remote = { ...relay, voiceEdgeCapable: true };
    const view = devices([primary, remote]);

    // 1. Enable ONLY voice edge (allowRelay=false, allowVoiceEdge=true)
    const reqs1 = mockHttp({ [paUrl("relay")]: view });
    await mount(<PublicAccessModal device={remote} view={view} onClose={vi.fn()} onSaved={vi.fn()} />);
    await toggleSwitch("启用音视频中继");
    await submitForm("保存");
    eq(reqs1[0]?.body, { enabled: true, port: 7790, allowRelay: false, allowVoiceEdge: true });
    await unmount();

    // 2. Enable BOTH public relay + voice edge
    const reqs2 = mockHttp({ [paUrl("relay")]: view });
    await mount(<PublicAccessModal device={remote} view={view} onClose={vi.fn()} onSaved={vi.fn()} />);
    await toggleSwitch("启用公网中继");
    await toggleSwitch("启用音视频中继");
    await submitForm("保存");
    eq(reqs2[0]?.body, { enabled: true, port: 7790, allowRelay: true, allowVoiceEdge: true });
    await unmount();

    // 3. Disable BOTH from a dual-enabled saved state -> enabled=false, both false
    const dualSaved = { ...remote, publicAccess: { enabled: true, port: 7790, allowRelay: true, allowVoiceEdge: true }, publicAccessStatus: { state: "ready" as const } };
    const reqs3 = mockHttp({ [paUrl("relay")]: view });
    await mount(<PublicAccessModal device={dualSaved} view={devices([primary, dualSaved])} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(statusTxt()).toBe("公网 + 音视频中继");
    await toggleSwitch("启用公网中继");
    await toggleSwitch("启用音视频中继");
    await submitForm("保存");
    eq(reqs3[0]?.body, { enabled: false, port: 7790, allowRelay: false, allowVoiceEdge: false });
    await unmount();

    // 4. Voice-edge-only remote device must not appear as a general relay invitation address
    const voiceOnly = {
      ...remote,
      publicAccess: { enabled: true, port: 7790, allowRelay: false, allowVoiceEdge: true },
      publicAccessStatus: { state: "ready" as const, effectiveOrigin: relayUrl },
    };
    expect(deviceInvitationAddresses(devices([primary, voiceOnly])).some((a) => a.url === relayUrl)).toBe(false);

    // 5. Primary Hub with autoIpv6 default-on shows switch ON, supports Re-check, sanitizes raw EHOSTUNREACH calmly, and persists opt-out cleanly.
    const autoHub = {
      ...primary,
      publicAccess: undefined,
      publicAccessStatus: {
        state: "unreachable" as const,
        autoIpv6: true,
        effectiveOrigin: "https://[3fff:1:2:3::1]:7790",
        detectedPublicIps: ["3fff:1:2:3::1"],
        error: "connect EHOSTUNREACH 3fff:1:2:3::1:7790 - Local (:::0)",
      },
    };
    const autoView = devices([autoHub], { currentDeviceId: autoHub.id });
    const reqsAuto = mockHttp({ [paUrl("host")]: autoView });
    await mount(<PublicAccessModal device={autoHub} view={autoView} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(statusTxt()).toBe("IPv6 暂不可达");
    expect(named("重新检测").hasAttribute("disabled")).toBe(false);
    expect(document.body.textContent).not.toContain("EHOSTUNREACH");
    expect(document.body.textContent).toContain("路由器防火墙或 IPv6 入站策略");
    await toggleSwitch("启用公网直连");
    await submitForm("保存");
    eq(reqsAuto[0]?.body, { enabled: false, port: 7790, allowRelay: false });
    await unmount();
  });

});
