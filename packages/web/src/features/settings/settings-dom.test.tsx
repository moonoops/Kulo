import { Buffer } from "node:buffer";
import { act } from "react";
import * as P from "@kulo/protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDomHarness, type MockHttpReply } from "../../../test/helpers/dom-harness";
import { eq, makeConnection, makeConnectionWorkspace, makeDevice, makeDeviceView, makeSettings, mo } from "../../../test/helpers/fixtures";
import { setLanguage } from "../../kulo-i18n";

const dom = createDomHarness();
const { click, expectImeEnterGuard, field, fill, find, mockHttp, mount, named, press, q, qa, submitForm, toggleInput, toggleSwitch, unmount } = dom;
let AddDeviceModal: typeof import("./add-device-modal").AddDeviceModal;
let IdentityModule: typeof import("./identity-module").IdentityModule;
let kuloRest: typeof import("../../kulo-api").kuloRest;
let MachinesModule: typeof import("./machines-module").MachinesModule;
let MemoryServicePanel: typeof import("./memory-service-panel").MemoryServicePanel;
let MobilePairingPanel: typeof import("./mobile-pairing-panel").MobilePairingPanel;
let PublicAccessModal: typeof import("./public-access-modal").PublicAccessModal;
let PushChannelsSection: typeof import("./push-channels-section").PushChannelsSection;

beforeAll(async () => {
  await dom.setup();
  ({ AddDeviceModal } = await import("./add-device-modal"));
  ({ IdentityModule } = await import("./identity-module"));
  ({ kuloRest } = await import("../../kulo-api"));
  ({ MachinesModule } = await import("./machines-module"));
  ({ MemoryServicePanel } = await import("./memory-service-panel"));
  ({ MobilePairingPanel } = await import("./mobile-pairing-panel"));
  ({ PublicAccessModal } = await import("./public-access-modal"));
  ({ PushChannelsSection } = await import("./push-channels-section"));
});
afterEach(async () => {
  setLanguage("zh-CN");
  await dom.cleanup();
});
afterAll(() => dom.teardown());

const lan = "http://192.168.1.10:7788", direct = "https://host.example:7790", relayUrl = "https://relay.example:7790";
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

function cmdInvite(url: string) {
  const pinned = url === direct || url === relayUrl;
  const input = {
    hubUrl: url, inviteToken: "offline-fixture-invitation-token", ...(pinned && { spkiSHA256: "a".repeat(64) }),
  };
  return {
    id: "computer", deviceId: "new-device", expiresAt: Date.now() + 600_000,
    ...P.formatDeviceInstallerInstructions(input),
    ...(pinned && { joinInstruction: P.formatDeviceChatInvitation({ ...input, hubId: "hub", hubName: primary.name }) }),
  };
}

async function openActions(d: P.InterconnectedDevice) {
  await click(`${d.name}操作`, "button", named(d.name, '[role="listitem"]'));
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
    expect(find("高级设置", "button")).toBeUndefined();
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
    expect(reqs.filter((r) => r.key === "GET /api/mobile/push/config")).toHaveLength(3);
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
    cases.forEach(([, state, label, color], i) => {
      const card = named(cards[i]!.name, '[role="listitem"]');
      expect(named(label, '[data-slot="chip"]', card).classList.contains(`chip--${color}`)).toBe(true);
      expect(card.textContent?.includes("请检查映射端口")).toBe(state === "unreachable");
    });
    eq(qa('[data-slot="chip"]', named(offline.name, '[role="listitem"]')).map((c) => c.textContent?.trim()), ["离线"]);
    const offMenu = await openActions(offline);
    expect(offMenu.textContent).not.toContain("移除设备");
    await click("公网中继设置", '[role="menuitem"]', offMenu);
    const dialog = named("公网中继设置", '[role="dialog"]'), ports = q(".kulo-form-grid.kulo-form-grid--pair", dialog);
    eq([ports.contains(field("监听端口")), ports.contains(field("外部端口"))], [true, true]);
    expect(alertEl(dialog).textContent).toContain("节点当前离线。");
  });

  it("revokes old QR, handles unreachable relay & trimmed QR retry", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const initial = endpoints.filter((e) => e.route !== "relay"), onInvitation = vi.fn();
    let released!: () => void;
    const rev = new Promise<void>((r) => { released = r; });
    const reqs = mockHttp({
      "GET /api/mobile/connection": seq({ ...connView(initial), discoverableRelays: [detected] }, connView(initial))
        .mockReturnValue(connView(endpoints)),
      [paUrl("relay")]: devices([primary, publicRelay]),
      "POST /api/mobile/invitations": seq(
        mobileInvite("old", initial),
        mobileInvite("trimmed", [...initial, { ...endpoints[2]!, relayNodeId: "another", relayNodeName: "Other" }]),
        mobileInvite("complete"),
      ),
      [invUrl("old")]: () => rev, [invUrl("trimmed")]: {}, [invUrl("complete")]: {},
    });
    await mount(<MobilePairingPanel view={devices([primary, relay])} onInvitation={onInvitation} onRefresh={vi.fn()} />);
    hasBody("局域网 · 公网直连 · Tailscale");
    await click("启用「VPS」公网中继");
    await submitForm("保存");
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

  it("P2P/push toggles, race guards, read-only collapse, QR refresh", async () => {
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
    expect(pushGet).not.toHaveBeenCalled();
    await click("手机扫码", '[role="tab"]');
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

  it("pins addresses, switches format, validates URL, guards SSH IME", async () => {
    const reqs = mockHttp({
      "POST /api/devices/invitations": cmdInvite(relayUrl), "DELETE /api/devices/invitations/computer": {},
    });
    await mount(<AddDeviceModal open view={devices([directHost, publicRelay])} onClose={vi.fn()} onRefresh={vi.fn()} />);
    await press(q('button[aria-haspopup="listbox"]', named("添加设备", '[role="dialog"]')));
    await click(`公网中继 · VPS · ${relayUrl}`, '[role="option"]', named("主机地址", '[role="listbox"]'));
    await click("生成接入命令");
    eq(reqs, [expect.objectContaining({
      key: "POST /api/devices/invitations", body: { hubUrl: relayUrl, requirePinned: true },
    })]);
    const formats = qa('button[aria-haspopup="listbox"]', named("添加设备", '[role="dialog"]'));
    await press(formats.find((b) => b.textContent?.includes("macOS / Linux"))!);
    await click("已安装 Kulo", '[role="option"]', named("命令格式", '[role="listbox"]'));
    expect(named("设备接入命令", "pre").textContent).toBe(cmdInvite(relayUrl).joinInstruction);

    await unmount();
    const connId = "connection-11111111-2222-3333-4444-555555555555";
    const sshCalls = mockHttp({
      "GET /api/devices/ssh/jobs": { jobs: [] },
      "POST /api/devices/ssh/jobs": { job: { status: "succeeded", deviceId: "new-device" } },
    });
    await mount(
      <AddDeviceModal open view={devices([primary], { sshSupported: true })} onClose={vi.fn()} onRefresh={vi.fn()}
        connections={makeConnectionWorkspace({ connections: [makeConnection({
          id: connId, name: "Test host", kind: "ssh", host: "ssh.example", username: "test",
          hostFingerprint: "SHA256:fixture", status: "verified", secretFields: [],
        })] })} />,
    );
    await click("SSH 连接", '[role="tab"]');
    const form = document.getElementById("kulo-device-ssh")!;
    await click("更多选项", "button", form);
    expectImeEnterGuard(field("工作目录"));
    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    mo(sshCalls.at(-1)!, { key: "POST /api/devices/ssh/jobs", body: { connectionId: connId } });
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

describe("IdentityModule & MemoryServicePanel DOM", () => {
  it("mounts with pending initial requests and switches to long-term memory without update depth errors", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise(() => {}));
    const memSpy = vi.spyOn(kuloRest, "getMemoryService").mockImplementation(() => new Promise(() => {}));
    const memSettings = makeSettings({ blocks: { memory: { value: {
      enabled: true, endpoint: "http://127.0.0.1:8888", endpoints: ["http://127.0.0.1:8888"],
      caCertPem: "", routerApiKeyEnv: "", workerApiKeyEnv: "", authFile: "",
      autoAttachTopLevelRouters: true, banks: { private: "kulo-private", shared: "kulo-shared" },
    } } } });
    try {
      await mount(<MemoryServicePanel settings={memSettings} onSettingsUpdated={vi.fn()} />);
      expect(memSpy).toHaveBeenCalledTimes(1);
      await unmount();

      memSpy.mockClear();
      await mount(<IdentityModule settings={memSettings} onSettingsUpdated={vi.fn()} />);
      const tabs = qa('[role="tab"]');
      expect(tabs.map((el) => el.textContent?.trim())).toEqual(["身份约定", "协作关系", "长期记忆", "近期工作"]);
      expect(memSpy).toHaveBeenCalledTimes(1);

      await click("长期记忆", '[role="tab"]');
      expect(named("长期记忆", '[role="tab"]').getAttribute("aria-selected")).toBe("true");
      hasBody("启用内置记忆");
    } finally {
      memSpy.mockRestore();
      fetchSpy.mockRestore();
    }
  });
});
