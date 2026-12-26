import { act } from "react";
import type { EnvNodeDescriptor, ExternalAgentScanCandidate, ExternalAgentScanResult, ExternalClientConnection } from "@kulo/protocol";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { makeEnvNode, makeRole, makeSettings } from "../../../test/helpers/fixtures";
import { deferred } from "../../../test/helpers/react-harness";
import type { ExternalAgentConnectApi } from "./external-agent-connect-card";

const dom = createDomHarness();
const { click, field, fill, find, mount, named, press, q, qa } = dom;
let ExternalAgentConnectModal: typeof import("./external-agent-connect-card").ExternalAgentConnectModal;
beforeAll(async () => {
  await dom.setup();
  ({ ExternalAgentConnectModal } = await import("./external-agent-connect-card"));
});
afterEach(async () => { await dom.cleanup(); vi.restoreAllMocks(); });
afterAll(() => dom.teardown());

const desktop = makeEnvNode({ name: "Mac Studio" });
const laptop = makeEnvNode({ id: "laptop", name: "MacBook" });
const scan = (env: EnvNodeDescriptor, ...candidates: Partial<ExternalAgentScanCandidate>[]): ExternalAgentScanResult => ({
  scannedAt: 1, devices: [env], candidates: candidates.map(c => ({
    kind: "opencode", label: "OpenCode", envId: env.id, envName: env.name, installed: true, online: true,
    status: "supported", alreadyConnected: false, ...c,
  })),
});
const client: ExternalClientConnection = {
  id: "opencode:laptop", kind: "opencode", envId: laptop.id, verifiedAt: 1, updatedAt: 1, models: [{ id: "chat-1", name: "Chat" }],
};
const result = {
  clientId: client.id, label: "OpenCode", kind: client.kind, envId: client.envId, verificationLevel: "roundtrip" as const,
  enabled: true, modelsCount: 1, settings: makeSettings({ externalClients: { [client.id]: client } }),
};
async function open(api: ExternalAgentConnectApi, envs = [desktop, laptop]) {
  const onClose = vi.fn(), onConnected = vi.fn();
  await mount(<ExternalAgentConnectModal open envs={envs} connected clientId="tab-1" expectedRevision={3}
    currentDeviceId={envs[0]?.id} api={api} onConnected={onConnected} onClose={onClose} />);
  return { onClose, onConnected };
}
async function switchTo(name: string) {
  await press(q('button[aria-haspopup="listbox"]'));
  await click(name, '[role="option"]');
}
const canConnect = () => !named("连接").hasAttribute("disabled");

it("expands the selected client to show its model efforts and service tiers", async () => {
  const { ExternalClientsList } = await import("./external-agents-list");
  const models = [{ id: "chat-1", name: "Chat", efforts: ["adaptive", "none", "low", "high"],
    serviceTiers: [{ id: "standard" }, { id: "ultrafast" }, { id: "special", name: "Custom Tier" }] }];
  await mount(<ExternalClientsList clients={[{ ...client, models }]} envs={[laptop]} />);
  const row = q('button[aria-expanded="false"]');
  expect(row.textContent).toContain("OpenCode @ MacBook");
  await press(row);
  expect(row.getAttribute("aria-expanded")).toBe("true");
  expect(document.body.textContent).toContain("自适应 / 关闭 / 低 / 高 · 标准 / Ultra Fast / Custom Tier");
});

it("keeps the shared roles revision for client verification and reloads a conflict without rewriting presets", async () => {
  const { ExternalClientsModule } = await import("./external-agents-list");
  const legacy = makeRole("coder", "Coder", { allowSubagents: true, externalClientId: client.id });
  const settings = makeSettings({
    blocks: { roles: { revision: 7, value: { coder: legacy } } },
    externalClients: { [client.id]: { ...client, verifiedAt: undefined } },
  });
  const initial = structuredClone(settings);
  const latest = makeSettings({ blocks: { roles: { revision: 8, value: { coder: legacy } } } });
  const onSettingsUpdated = vi.fn();
  const verify = "POST /api/external-clients/opencode%3Alaptop/verify";
  const calls = dom.mockHttp({
    [verify]: () => Response.json({ error: "Conflict" }, { status: 409 }),
    "GET /api/settings": latest,
  });
  await mount(<ExternalClientsModule settings={settings} envs={[laptop]} onSettingsUpdated={onSettingsUpdated} />);
  await click("验证连接");
  expect(calls.map(c => c.key)).toEqual([verify, "GET /api/settings"]);
  expect(calls[0].body).toEqual({ expectedRevision: 7 });
  expect(onSettingsUpdated).toHaveBeenCalledExactlyOnceWith(latest);
  expect(settings).toStrictEqual(initial);
});

it("can choose a newly discovered computer even before the device snapshot arrives", async () => {
  const pending = deferred<ExternalAgentScanResult>();
  const scanExternalAgents = vi.fn().mockReturnValue(pending.promise);
  const connectExternalAgent = vi.fn().mockResolvedValue(result);
  await open({ scanExternalAgents, connectExternalAgent }, []);
  expect(document.body.textContent).toContain("正在扫描");
  expect(document.body.textContent).not.toContain("暂无可用电脑");
  await act(async () => pending.resolve({ ...scan(laptop, {}), devices: [desktop, laptop] }));
  expect(document.body.textContent).toContain("未检测到已安装的客户端");
  await switchTo("MacBook");
  await click("OpenCode", '[role="option"]');
  expect(scanExternalAgents).toHaveBeenCalledOnce();
  await click("连接");
  expect(connectExternalAgent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ envId: "laptop", kind: "opencode" }));
});

it("only connects the chosen Agent on the selected computer and closes after success", async () => {
  const scanExternalAgents = vi.fn<ExternalAgentConnectApi["scanExternalAgents"]>(async body => body?.envId === laptop.id ? scan(laptop, {})
    : scan(desktop, {}, { kind: "pi", label: "Pi" }));
  const connectExternalAgent = vi.fn().mockRejectedValueOnce(new Error("验证失败")).mockResolvedValue(result);
  const { onClose, onConnected } = await open({ scanExternalAgents, connectExternalAgent });
  expect(qa('[role="option"]').map(el => el.textContent)).toEqual(["OpenCode", "Pi"]);
  expect(canConnect()).toBe(false);
  await click("OpenCode", '[role="option"]');
  expect(canConnect()).toBe(true);
  await switchTo("MacBook");
  expect(scanExternalAgents.mock.calls.map(([body]) => body?.envId)).toEqual(["local", "laptop"]);
  expect(find("Pi", '[role="option"]')).toBeUndefined();
  expect(canConnect()).toBe(false);
  await click("OpenCode", '[role="option"]');
  expect(q('[role="option"]').getAttribute("aria-selected")).toBe("true");
  expect(connectExternalAgent).not.toHaveBeenCalled();
  await click("连接");
  expect(document.body.textContent).toContain("验证失败");
  expect(onConnected).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
  await click("重试");
  expect(connectExternalAgent).toHaveBeenCalledTimes(2);
  expect(connectExternalAgent.mock.calls[1][0]).toEqual({
    kind: "opencode", clientId: "tab-1", commandId: expect.any(String), envId: laptop.id, runTest: true,
  });
  expect(onConnected).toHaveBeenCalledWith(result);
  expect(onClose).toHaveBeenCalledOnce();
});

it("ignores an old device's scan and does not transfer advanced connection details", async () => {
  const delayed = deferred<ExternalAgentScanResult>();
  const scanExternalAgents = vi.fn<ExternalAgentConnectApi["scanExternalAgents"]>(async body => body?.envId === desktop.id ? delayed.promise
    : scan(laptop, { alreadyConnected: true, connectedClientId: client.id, connectedVerified: true, executable: "/tmp/my-opencode" }));
  const connectExternalAgent = vi.fn();
  await open({ scanExternalAgents, connectExternalAgent });
  await switchTo("MacBook");
  await act(async () => delayed.resolve(scan(desktop, { kind: "pi", label: "Pi" })));
  expect(find("Pi", '[role="option"]')).toBeUndefined();
  await press(q('[role="option"]'));
  await click("再添一个");
  expect(field("显示名称").value).toBe("OpenCode 2");
  expect(field("可执行文件绝对路径").value).toBe("/tmp/my-opencode");
  await fill("显示名称", "工作账户");
  await switchTo("Mac Studio");
  await click("手动指定客户端路径");
  expect(field("显示名称").value).toBe("");
  expect(field("可执行文件绝对路径").value).toBe("");
  expect(connectExternalAgent).not.toHaveBeenCalled();
});

it("creates a separate named profile and prevents another request or dismissal before the reply", async () => {
  const pending = deferred<typeof result>();
  const scanExternalAgents = vi.fn().mockResolvedValue(scan(laptop, {
    alreadyConnected: true, connectedClientId: client.id, connectedVerified: true, executable: "/tmp/my-opencode",
  }));
  const connectExternalAgent = vi.fn().mockReturnValue(pending.promise);
  const { onClose } = await open({ scanExternalAgents, connectExternalAgent }, [laptop]);
  await press(q('[role="option"]'));
  expect(canConnect()).toBe(false);
  await click("再添一个");
  await fill("显示名称", "工作账户");
  await click("检测并连接");
  expect(connectExternalAgent).toHaveBeenCalledExactlyOnceWith({
    kind: "opencode", envId: laptop.id, label: "工作账户", executable: "/tmp/my-opencode", createInstance: true,
    clientId: "tab-1", commandId: expect.any(String), runTest: true,
  });
  expect(named("取消").hasAttribute("disabled")).toBe(true);
  expect(q('button[aria-haspopup="listbox"]').hasAttribute("disabled")).toBe(true);
  expect(named("检测并连接").hasAttribute("data-pending")).toBe(true);
  expect(onClose).not.toHaveBeenCalled();
  const profile = { ...client, id: "opencode:laptop:2", agentRef: "2", label: "工作账户" };
  await act(async () => pending.resolve({ ...result, label: profile.label, clientId: profile.id,
    settings: makeSettings({ externalClients: { [client.id]: client, [profile.id]: profile } }),
  }));
  expect(onClose).toHaveBeenCalledOnce();
});

it("keeps signed-out clients unconnectable, then verifies the existing profile by id after login", async () => {
  const saved = { alreadyConnected: true, connectedClientId: client.id, connectedVerified: false };
  const scanExternalAgents = vi.fn().mockResolvedValueOnce(scan(laptop, { ...saved, authenticated: false }))
    .mockResolvedValue(scan(laptop, { ...saved, authenticated: true }));
  const connectExternalAgent = vi.fn();
  const verifyExternalClient = vi.fn().mockResolvedValue({ ...result, verifiedAt: 1, enabledRoleIds: [] });
  const { onConnected } = await open({ scanExternalAgents, connectExternalAgent, verifyExternalClient }, [laptop]);
  await press(q('[role="option"]'));
  expect(document.body.textContent).toContain("opencode auth login");
  expect(canConnect()).toBe(false);
  await click("重新扫描");
  expect(verifyExternalClient).not.toHaveBeenCalled();
  await click("验证并启用");
  expect(verifyExternalClient).toHaveBeenCalledWith(client.id, expect.objectContaining({ expectedRevision: 3 }));
  expect(connectExternalAgent).not.toHaveBeenCalled();
  expect(onConnected).toHaveBeenCalledOnce();
});

it("distinguishes failed scans, empty results and offline devices without connecting", async () => {
  const scanExternalAgents = vi.fn().mockRejectedValueOnce(new Error("无法扫描")).mockResolvedValue(scan(desktop));
  const connectExternalAgent = vi.fn();
  await open({ scanExternalAgents, connectExternalAgent }, [desktop, { ...laptop, online: false }]);
  expect(document.body.textContent).toContain("无法扫描");
  expect(document.body.textContent).not.toContain("未检测到");
  await click("重新扫描");
  expect(document.body.textContent).toContain("未检测到");
  await switchTo("MacBook · 离线");
  expect(document.body.textContent).toContain("设备离线");
  expect(canConnect()).toBe(false);
  expect(scanExternalAgents).toHaveBeenCalledTimes(2);
  expect(connectExternalAgent).not.toHaveBeenCalled();
});
