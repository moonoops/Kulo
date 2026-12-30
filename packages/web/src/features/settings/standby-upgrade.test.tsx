import { act } from "react";
import type { DeviceInterconnectionView, InterconnectedDevice } from "@kulo/protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDomHarness, type MockHttpReply } from "../../../test/helpers/dom-harness";
import { makeDevice, makeDeviceView } from "../../../test/helpers/fixtures";

const dom = createDomHarness();
const { click, find, mount, named, q } = dom;
let MachinesModule: typeof import("./machines-module").MachinesModule;
beforeAll(async () => {
  await dom.setup();
  ({ MachinesModule } = await import("./machines-module"));
});
afterEach(async () => dom.cleanup());
afterAll(() => dom.teardown());

const hub = makeDevice({ id: "primary", name: "Hub" });
const laptop = makeDevice({ id: "computer", name: "Laptop", kind: "reverse-ws", warmStandbyCapable: true });
const relay = makeDevice({
  id: "relay", name: "VPS", kind: "ssh", clusterRole: "peer", updateMode: "peer-bundle",
  info: { hostname: "host", platform: "linux", arch: "x64", release: "", cpu: "", ips: [], memoryBytes: 1024 },
  standbyUpgradeCapable: true, remoteUpdateCapable: true, publicRelayCapable: true,
  publicAccess: { enabled: true, port: 7790, allowRelay: true }, publicAccessStatus: { state: "ready" },
});
const view = (device: Partial<InterconnectedDevice> = {}, opt: Partial<DeviceInterconnectionView> = {}) =>
  makeDeviceView([hub, laptop, { ...relay, ...device }], { role: "joined", currentDeviceId: laptop.id, sshSupported: true, ...opt });
const path = "POST /api/devices/relay/standby-upgrade";
const menu = '[role="menuitem"]';
const detail = () => named("设备详情", '[role="region"]');
const actions = async () => {
  await click("VPS操作");
  return named("VPS操作", '[role="menu"]');
};

async function show(initial: DeviceInterconnectionView, routes: Record<string, MockHttpReply> = {}) {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  let data = initial;
  const calls = dom.mockHttp({
    "GET /api/devices": () => data,
    "GET /api/mobile/push/config": { registeredDevices: [], pushRelayEnabled: false, relayPolicy: { enabled: false } },
    "GET /api/mobile/cloud/p2p/config": { enabled: false, canManageCloudP2p: true },
    "GET /api/push/channels": { channels: [] },
    ...routes,
  });
  await mount(<MachinesModule envs={[]} />);
  await click("查看VPS详情");
  return {
    writes: () => calls.filter(c => c.method !== "GET"),
    refresh: async (next: DeviceInterconnectionView) => {
      data = next;
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    },
  };
}

describe("upgrading a connected Linux SSH relay to standby", () => {
  it("starts one operation, follows the server's phase and cancels the exact job even while offline", async () => {
    const op = { operationId: "first", phase: "downloading" as const };
    const { writes, refresh } = await show(view(), {
      [path]: (body?: Record<string, unknown>) => view({ standbyUpgrade: body?.cancel ? { ...op, phase: "cancelled" } : op }),
    });
    expect((await actions()).textContent).toContain("公网中继设置");
    await click("升级为备用主机", menu);
    expect(writes()).toMatchObject([{ key: path, body: {} }]);
    expect(detail().textContent).toContain("正在下载");
    expect(detail().textContent).toContain("公网中继");
    const activeMenu = await actions();
    expect(activeMenu.textContent).toContain("公网中继设置");
    expect(activeMenu.textContent).not.toMatch(/升级|移除设备|设为备用主机/);
    await click("VPS操作");
    await refresh(view({ status: "offline", standbyUpgradeCapable: false, standbyUpgrade: { ...op, phase: "waiting" } }));
    expect(detail().textContent).toContain("等待任务完成");
    await click("取消升级");
    expect(writes().map(c => c.body)).toEqual([{}, { cancel: true, operationId: op.operationId }]);
    expect(detail().textContent).toContain("升级已取消");
  });

  it("shows a failure, retries and keeps relay actions after the device becomes a real standby", async () => {
    const upgrade = { operationId: "retry", phase: "verifying" as const };
    const { writes, refresh } = await show(view({ standbyUpgrade: { operationId: "failed", phase: "failed", error: "设备未能回连" } }), {
      [path]: view({ standbyUpgrade: upgrade }),
    });
    expect(q('[role="alert"]', detail()).textContent).toContain("设备未能回连");
    await click("重试升级为备用主机", menu, await actions());
    expect(writes()).toMatchObject([{ key: path }]);
    expect(detail().textContent).toContain("正在校验");
    expect(detail().textContent).not.toContain("设备未能回连");
    const promoted = { kind: "reverse-ws", clusterRole: "standby", warmStandbyCapable: true, standbyUpgradeCapable: false } as const;
    await refresh(view({ ...promoted, standbyUpgrade: { ...upgrade, phase: "switching" } }));
    expect(find("取消升级", "button")).toBeUndefined();
    expect((await actions()).textContent).not.toMatch(/切换为主机|取消备用主机/);
    await click("VPS操作");
    await refresh(view({ ...promoted, syncStatus: { state: "synced", canPromote: true } }));
    expect(detail().textContent).toContain("已完成");
    expect(detail().textContent).toContain("公网中继");
    const ready = await actions();
    for (const action of ["公网中继设置", "切换为主机", "取消备用主机"]) named(action, menu, ready);
    await click("公网中继设置", menu);
    named("公网中继设置", '[role="dialog"]');
    expect(writes()).toHaveLength(1);
  });

  it("requires an eligible idle online device and standby permission independently of relay access", async () => {
    const denied = { canManageStandby: false };
    const { writes, refresh } = await show(view({}, denied));
    const updating = { state: "updating", updatedAt: 1 } as const;
    for (const state of [view({}, denied), view({ standbyUpgradeCapable: undefined }), view({ status: "offline" }), view({ updateStatus: updating })]) {
      await refresh(state);
      const choices = (await actions()).textContent;
      expect(choices).toContain("公网中继设置");
      expect(choices).not.toContain("备用主机");
      await click("VPS操作");
    }
    await refresh(view({ standbyUpgrade: { operationId: "pending", phase: "probing" } }, denied));
    expect(find("取消升级", "button")).toBeUndefined();
    expect(writes()).toHaveLength(0);
  });

  it("surfaces a rejected request without starting a normal update or faking a standby grant", async () => {
    const { writes } = await show(view(), {
      [path]: Response.json({ error: "设备当前无法升级。" }, { status: 409 }),
    });
    await click("升级为备用主机", menu, await actions());
    expect(document.body.textContent).toContain("设备当前无法升级。");
    expect(detail().textContent).not.toContain("备用主机");
    expect((await actions()).textContent).toContain("升级为备用主机");
    expect(writes()).toMatchObject([{ key: path }]);
  });

  it("uses the existing direct grant for a fully installed host, even when it also serves as a relay", async () => {
    const full = { kind: "reverse-ws", updateMode: "headless-runtime", standbyUpgradeCapable: false, warmStandbyCapable: true } as const;
    const { writes } = await show(view(full), {
      "POST /api/devices/relay/standby": view({ ...full, clusterRole: "standby" }),
    });
    const choices = await actions();
    expect(choices.textContent).not.toMatch(/升级为备用主机|重新接入/);
    await click("设为备用主机", menu, choices);
    expect(writes()).toMatchObject([{ key: "POST /api/devices/relay/standby", body: { enabled: true } }]);
    expect(detail().textContent).toContain("备用主机");
    expect(detail().textContent).toContain("公网中继");
  });

  it("re-pairs an old command peer through the SSH picker without selecting an unrelated server", async () => {
    const { writes } = await show(view({ kind: "reverse-ws", updateMode: undefined, standbyUpgradeCapable: false }), {
      "GET /api/devices/ssh/jobs": { jobs: [] },
      "GET /api/devices/ssh/local-hosts?sshSourceDeviceId=computer": {
        sshSupported: true, sshSourceDeviceId: "computer", hosts: [{ alias: "other", hostname: "other.example", port: 22 }],
      },
    });
    const choices = await actions();
    expect(choices.textContent).not.toContain("升级为备用主机");
    await click("通过 SSH 重新接入", menu, choices);
    const dialog = named("添加设备", '[role="dialog"]');
    expect(named("SSH 连接", '[role="tab"]', dialog).getAttribute("aria-selected")).toBe("true");
    expect(q('[role="option"]', dialog).textContent).toContain("other");
    expect(q('[role="option"][aria-selected="true"]', dialog)).toBeNull();
    expect(named("添加设备", "button", dialog).hasAttribute("disabled")).toBe(true);
    expect(writes()).toHaveLength(0);
  });
});
