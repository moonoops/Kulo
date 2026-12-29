import { act } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type * as P from "@kulo/protocol";
import { createDomHarness, type MockHttpReply } from "../../../test/helpers/dom-harness";
import { makeConnection, makeConnectionWorkspace, makeDevice, makeDeviceView } from "../../../test/helpers/fixtures";

const dom = createDomHarness();
const { click, field, fill, mockHttp, mount, named, q, qa, submitForm } = dom;
let MachinesModule: typeof import("./machines-module").MachinesModule;
beforeAll(async () => {
  await dom.setup();
  ({ MachinesModule } = await import("./machines-module"));
});
afterEach(async () => dom.cleanup());
afterAll(() => dom.teardown());

const hub = makeDevice({ id: "hub-mac", name: "MacMini" });
const peer = makeDevice({ id: "book", name: "MacBook", kind: "reverse-ws" });
const record = makeConnection({
  id: "connection-10000000-2222-3333-4444-555555555555", name: "Build", kind: "ssh", host: "build.example.org", port: 22,
  username: "dev", secretFields: ["password"], category: "credential",
});
const verified = { ...record, status: "verified" as const, hostFingerprint: "SHA256:fixture" };
const testPath = `POST /api/connections/${record.id}/test`;
const trustPath = `POST /api/connections/${record.id}/trust`;
const openEditor = () => click("向 Hub 添加 SSH 凭据");
const sshDialog = () => named("添加设备", '[role="dialog"]');
const selected = () => q('[role="option"][aria-selected="true"]', sshDialog())?.textContent;
async function show(options: {
  routes?: Record<string, MockHttpReply>; records?: P.ConnectionRecordView[]; fromHub?: boolean; canManage?: boolean; boundId?: string; vault?: boolean;
} = {}) {
  const devices = [hub, peer];
  if (options.boundId) devices.push(makeDevice({ kind: "ssh", sshConnectionId: options.boundId }));
  const view = makeDeviceView(devices, { currentDeviceId: options.fromHub ? hub.id : peer.id, role: options.fromHub ? "hub" : "joined" });
  const calls = mockHttp({
    "GET /api/devices": view,
    "GET /api/mobile/connection": { candidates: [], tailscale: { mode: "system", state: "Running" } },
    "GET /api/mobile/cloud/p2p/config": { enabled: false, canManageCloudP2p: true, vaultAvailable: true },
    "GET /api/mobile/push/config": { registeredDevices: [], pushRelayEnabled: false, relayPolicy: { enabled: false } },
    "GET /api/push/channels": { canManagePushCredentials: true, vaultAvailable: true, channels: [] },
    "POST /api/mobile/invitations": Response.json({}, { status: 403 }),
    "GET /api/devices/ssh/jobs": { jobs: [] },
    "GET /api/devices/ssh/local-hosts": { sshSupported: true, hosts: [{ alias: "host-box", hostname: "hub.example.org", port: 22 }] },
    "GET /api/devices/ssh/local-hosts?sshSourceDeviceId=book": { sshSourceDeviceId: peer.id, sshSupported: true, hosts: [{ alias: "peer-box", hostname: "peer.example.org", port: 22 }] },
    "POST /api/devices/ssh/jobs": { job: { jobId: "j", status: "running", stage: "probing", startedAt: Date.now(), connectionId: record.id } },
    "POST /api/connections": { connection: record },
    [testPath]: { connection: verified },
    ...options.routes,
  });
  const onConnectionsRefresh = vi.fn();
  const connections = makeConnectionWorkspace({
    connections: options.records ?? [], canManageHub: options.canManage ?? true, localHost: !!options.fromHub, vault: { available: options.vault ?? true },
  });
  await mount(<MachinesModule envs={[]} connections={connections} onConnectionsRefresh={onConnectionsRefresh} />);
  await click("添加设备");
  await click("SSH 连接", '[role="tab"]');
  return { calls, onConnectionsRefresh };
}

async function save() {
  await fill("名称", record.name);
  await fill("服务器地址", record.host!);
  await fill("用户名", record.username!);
  await fill("密码", "fixture");
  await submitForm("保存并连接");
}

describe("Hub SSH credentials in device onboarding", () => {
  it("keeps onboarding open, confirms trust on the Hub, and selects the verified credential before a snapshot refresh", async () => {
    const { calls, onConnectionsRefresh } = await show({ routes: {
      [testPath]: vi.fn()
        .mockReturnValueOnce({ connection: record, requiresTrust: true, fingerprint: verified.hostFingerprint })
        .mockReturnValueOnce({ connection: verified }),
      [trustPath]: { connection: record },
    } });
    await openEditor();
    const config = named("添加 SSH 凭据", '[role="dialog"]');
    expect(config.textContent).toContain(hub.name);
    expect(config.textContent).not.toContain("凭据类型");
    expect(config.textContent).not.toContain("手动填写主机与密码/私钥");
    dom.expectImeEnterGuard(field("服务器地址"));
    await save();
    expect(calls.find((r) => r.path === "/api/connections")?.body).toMatchObject({ host: record.host, username: record.username, kind: "ssh" });
    expect(calls.every((r) => !r.body?.sshDeviceId && !r.body?.sshConfigHost)).toBe(true);
    expect(calls.some((r) => r.key === trustPath)).toBe(false);
    await click("信任并连接");
    expect(calls.some((r) => r.key === trustPath)).toBe(true);
    expect(onConnectionsRefresh).toHaveBeenCalled();
    expect(qa('[role="dialog"]')).toHaveLength(1);
    expect(selected()).toContain(record.name);
    expect(sshDialog().textContent).toContain(hub.name);
    expect(calls.some((r) => r.key === "POST /api/devices/ssh/jobs")).toBe(false);
    await act(async () => { q("#kulo-device-ssh").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    const job = calls.find((r) => r.key === "POST /api/devices/ssh/jobs")?.body;
    expect(job?.connectionId).toBe(record.id);
    expect(job?.sshSourceDeviceId).toBeUndefined();
    expect(job?.sshConfigHost).toBeUndefined();
  });

  it("cancels the nested editor without closing the SSH picker or overwriting its working directory", async () => {
    const { calls } = await show();
    await click("更多选项", "button", sshDialog());
    await fill("工作目录", "/opt/work");
    const before = selected();
    await openEditor();
    await click("取消", "button", named("添加 SSH 凭据", '[role="dialog"]'));
    expect(field("工作目录").value).toBe("/opt/work");
    expect(selected()).toBe(before);
    expect(calls.some(r => r.path.startsWith("/api/connections"))).toBe(false);
  });

  it("keeps the form on save failure and waits for a verified result with a fingerprint before switching to the Hub", async () => {
    const { calls } = await show({ routes: {
      "POST /api/connections": vi.fn()
        .mockReturnValueOnce(Response.json({ error: "private message" }, { status: 500 }))
        .mockReturnValueOnce({ connection: record }),
      [testPath]: vi.fn()
        .mockReturnValueOnce({ connection: { ...verified, hostFingerprint: undefined } })
        .mockReturnValueOnce({ connection: verified }),
    } });
    await openEditor();
    await save();
    expect(field("服务器地址").value).toBe(record.host);
    expect(document.body.textContent).not.toContain("private message");
    expect(calls.some(r => r.key === testPath)).toBe(false);
    await submitForm("保存并连接");
    expect(sshDialog().textContent).toContain(peer.name);
    expect(document.body.textContent).toContain("此 SSH 凭据尚未就绪");
    await click("重试连接");
    expect(sshDialog().textContent).toContain(hub.name);
    expect(selected()).toContain(record.name);
    expect(calls.filter(r => r.path === "/api/connections")).toHaveLength(2);
  });

  it("allows correction after a failed verification and edits the same record using the latest revision", async () => {
    const { calls } = await show({ fromHub: true, records: [record], routes: {
      [testPath]: vi.fn()
        .mockReturnValueOnce({ connection: { ...record, status: "error", revision: 2 }, errorCode: "connection_auth_failed" })
        .mockReturnValueOnce({ connection: { ...verified, revision: 3 } }),
      "POST /api/connections": { connection: { ...record, revision: 3 } },
    } });
    await click("前往验证");
    expect(document.body.textContent).toContain("请检查 SSH 账号和凭据");
    expect(selected()).not.toContain(record.name);
    await click("修改凭据");
    expect(field("服务器地址").value).toBe(record.host);
    expect(field("密码").value).toBe("");
    await fill("密码", "replacement-fixture");
    await submitForm("保存");
    expect(calls.filter(r => r.path === "/api/connections")).toMatchObject([{ body: { id: record.id, expectedRevision: 2 } }]);
    expect(selected()).toContain(record.name);
  });

  it("requires explicit selection when several credentials are pending and skips aliases and bound records", async () => {
    const another = { ...record, id: "connection-aaaaaaaaaaaaaaaa", name: "Other" };
    const bound = { ...record, id: "connection-cccccccccccccccc", name: "Bound" };
    const { calls } = await show({ fromHub: true, boundId: bound.id, records: [another, record, bound, {
      ...another, id: "connection-bbbbbbbbbbbbbbbb", name: "Reference", sshDeviceId: peer.id, sshConfigHost: "not-a-secret",
    }] });
    await click("前往验证");
    expect(calls.some(r => r.key === testPath)).toBe(false);
    const choose = named("验证 SSH 凭据", '[role="dialog"]');
    await dom.press(q('button[aria-haspopup="listbox"]', choose));
    const options = qa('[role="option"]', named("Hub 保存的 SSH 凭据", '[role="listbox"]'));
    expect(options).toHaveLength(2);
    await dom.press(options.find(el => el.textContent?.includes(record.name))!);
    await click("继续", "button", choose);
    expect(selected()).toContain(record.name);
    expect(calls.filter(r => r.key === testPath)).toHaveLength(1);
  });

  it("does not expose the Hub editor without connection management permission", async () => {
    await show({ fromHub: true, canManage: false, records: [record] });
    expect(dom.find("向 Hub 添加 SSH 凭据", "button")).toBeUndefined();
    expect(dom.find("前往验证", "button")).toBeUndefined();
  });

  it("does not test a device SSH reference returned instead of a Hub credential", async () => {
    const { calls } = await show({ routes: {
      "POST /api/connections": { connection: { ...record, sshDeviceId: peer.id, sshConfigHost: "peer-box" } },
    } });
    await openEditor();
    await save();
    expect(document.body.textContent).toContain("连接已变更");
    expect(field("密码").value).toBe("");
    expect(calls.some(r => r.key === testPath)).toBe(false);
  });

  it("identifies an unavailable Hub vault and blocks credential submission from the peer", async () => {
    const { calls } = await show({ vault: false });
    await openEditor();
    expect(named("添加 SSH 凭据", '[role="dialog"]').textContent).toContain("Hub 凭据库不可用");
    expect(field("密码").disabled).toBe(true);
    expect(named("保存并连接").hasAttribute("disabled")).toBe(true);
    expect(calls.some(r => r.path.startsWith("/api/connections"))).toBe(false);
  });
});
