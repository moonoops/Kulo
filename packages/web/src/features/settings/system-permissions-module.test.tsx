import { renderToStaticMarkup } from "react-dom/server";
import { Select } from "@heroui/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EnvNodeDescriptor, MemoryServiceSnapshot } from "@kulo/protocol";
import { makeSettings } from "../../../test/helpers/fixtures";
import { readMicrophonePermission } from "../system-permissions/system-permissions";
import { MemoryConnectionForm, memoryConnectionEditor } from "./memory-service-panel";
import { SETTINGS_MODULES, settingsModuleTitle } from "./settings-helpers";
import { nextPendingDesktopPermission, permissionCanBeRequested, SystemPermissionsModule } from "./system-permissions-module";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const darwinEnv: EnvNodeDescriptor = {
  id: "remote", name: "办公室 Mac", kind: "reverse-ws", online: true, platform: "darwin", arch: "arm64",
  rootDir: "/workspace", capabilities: ["agent-desktop"], connectedAt: 1, lastSeenAt: 1,
};

describe("system permissions and cross-platform convergence", () => {
  it("registers permissions module and scopes permissions by local, remote, and non-macOS devices", () => {
    expect(SETTINGS_MODULES.find((m) => m.id === "permissions")).toMatchObject({ title: "系统权限", icon: "shield" });
    expect(settingsModuleTitle("permissions", "en")).toBe("System permissions");
    vi.spyOn(Select, "Popover").mockImplementation(({ children }) => <>{children}</>);

    const unmatched = renderToStaticMarkup(<SystemPermissionsModule envs={[darwinEnv]} />);
    const unmatchedTable = unmatched.slice(unmatched.indexOf('aria-label="系统权限列表"'));
    expect(unmatched).toContain("当前客户端");
    expect(unmatched).toContain("办公室 Mac");
    expect(unmatchedTable).toContain("麦克风");
    expect(unmatchedTable).not.toContain("辅助功能");

    const localMac: EnvNodeDescriptor = { ...darwinEnv, id: "local", name: "MacBook-Pro.local", kind: "local" };
    const offlineMac: EnvNodeDescriptor = { ...darwinEnv, id: "offline", name: "离线工作站", online: false };
    const allThree = renderToStaticMarkup(<SystemPermissionsModule envs={[offlineMac, darwinEnv, localMac]} currentDeviceId="local" />);
    expect(allThree.split('<span class="kulo-device-local-tag">本机</span>').length - 1).toBeGreaterThanOrEqual(2);
    const list = allThree.slice(allThree.indexOf('role="listbox"'));
    expect(list.indexOf("MacBook-Pro.local")).toBeLessThan(list.indexOf("办公室 Mac"));
    expect(list.indexOf("办公室 Mac")).toBeLessThan(list.indexOf("离线工作站"));
    expect(allThree).toContain("辅助功能");
    expect(allThree).toContain("屏幕录制");

    const remoteOnly = renderToStaticMarkup(
      <SystemPermissionsModule envs={[localMac, { ...darwinEnv, id: "macmini", name: "MacMini" }]} currentDeviceId="local" entry={{ id: "e1", kind: "accessibility", envId: "macmini" }} />,
    );
    const remoteTable = remoteOnly.slice(remoteOnly.indexOf('aria-label="系统权限列表"'));
    expect(remoteTable).not.toContain("麦克风");
    expect(remoteTable).toContain("辅助功能");

    const localLinux: EnvNodeDescriptor = { ...localMac, id: "linux-local", name: "LocalStation", platform: "linux", capabilities: ["fs", "bash"] };
    const remoteWin: EnvNodeDescriptor = { ...darwinEnv, id: "win-remote", name: "WinPC", platform: "win32", capabilities: ["fs"] };
    const linuxHtml = renderToStaticMarkup(<SystemPermissionsModule envs={[localLinux, remoteWin]} currentDeviceId="linux-local" />);
    expect(linuxHtml).not.toContain("WinPC");
    expect(linuxHtml).not.toContain("不支持 macOS 系统权限检查");
  });

  it("evaluates permission requestability, desktop queue progression, Windows memory hiding, and browser mic fallback", async () => {
    expect(["granted", "restricted", "unsupported", undefined].map((s) => permissionCanBeRequested(s as never))).toEqual([false, false, false, false]);
    expect(["not-determined", "denied", "unknown"].map((s) => permissionCanBeRequested(s as never))).toEqual([true, true, true]);
    expect(nextPendingDesktopPermission(["accessibility", "screen"], () => "denied")).toBe("accessibility");
    expect(nextPendingDesktopPermission(["accessibility", "screen"], (k) => (k === "accessibility" ? "granted" : "denied"))).toBe("screen");

    const s = makeSettings();
    const baseProps = {
      settings: s, editor: memoryConnectionEditor(s.blocks.memory),
      onChange: vi.fn(), onSave: vi.fn(), onEnabledChange: vi.fn(), onProbe: vi.fn(), onDiscard: vi.fn(), onReload: vi.fn(),
    };
    const winSnap: MemoryServiceSnapshot = {
      revision: 1, deviceName: "WinPC", platform: "win32", installed: false, running: false,
      connection: s.blocks.memory.value, jobs: [], inputs: [],
    };
    expect(renderToStaticMarkup(<MemoryConnectionForm {...baseProps} snapshot={winSnap} />)).not.toContain("本机服务");
    expect(renderToStaticMarkup(<MemoryConnectionForm {...baseProps} snapshot={{ ...winSnap, platform: "linux" }} />)).toContain("本机服务");

    const query = vi.fn().mockResolvedValue({ state: "prompt" });
    vi.stubGlobal("window", {
      isSecureContext: true,
      kuloDesktop: { systemPermissions: { status: vi.fn().mockResolvedValue({ platform: "linux", permissions: [{ kind: "microphone", state: "unsupported" }] }), requestMicrophone: vi.fn(), openSettings: vi.fn() } },
    });
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn() }, permissions: { query } });
    expect(await readMicrophonePermission()).toEqual({ kind: "microphone", state: "not-determined" });
    expect(query).toHaveBeenCalledOnce();
  });
});
