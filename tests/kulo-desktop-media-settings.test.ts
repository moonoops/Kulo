import type { IpcMain, IpcMainInvokeEvent } from "electron";
import { describe, expect, it, vi } from "vitest";
import { configureDesktopSystemPermissionHandlers, createDesktopSystemPermissions } from "../packages/desktop/src/system-permissions.js";

function fixture(platform: NodeJS.Platform = "darwin") {
  type Options = Parameters<typeof createDesktopSystemPermissions>[0];
  const mediaStatus = vi.fn<Options["mediaStatus"]>((kind) => kind === "camera" ? "not-determined" : "granted");
  const askForMedia = vi.fn<Options["askForMedia"]>(async () => false);
  const openExternal = vi.fn(async (_url: string) => {});
  const app = {
    packaged: true, execPath: "/Example/Custom Name.app/Contents/MacOS/Kulo",
    ownsRuntime: vi.fn(() => true), showItemInFolder: vi.fn(),
  };
  const permissions = createDesktopSystemPermissions({ platform, mediaStatus, askForMedia, openExternal, app });
  return { mediaStatus, askForMedia, openExternal, app, permissions };
}

describe("desktop media settings", () => {
  it("silently checks both devices and only asks for the selected media type on macOS", async () => {
    const f = fixture();
    const initial = f.permissions.status();
    expect(initial).toEqual({
      platform: "darwin", canRevealApp: true,
      permissions: [{ kind: "microphone", state: "granted" }, { kind: "camera", state: "not-determined" }],
    });
    expect(f.askForMedia).not.toHaveBeenCalled();
    expect(f.openExternal).not.toHaveBeenCalled();
    f.askForMedia.mockImplementationOnce(async () => {
      f.mediaStatus.mockImplementation((kind) => kind === "camera" ? "denied" : "granted");
      return false;
    });
    const first = f.permissions.requestCamera();
    expect(f.permissions.requestCamera()).toBe(first);
    expect((await first).permissions[1]).toEqual({ kind: "camera", state: "denied" });
    expect(f.askForMedia.mock.calls).toEqual([["camera"]]);
    expect(f.openExternal).not.toHaveBeenCalled();
    await f.permissions.requestCamera();
    expect(f.openExternal.mock.calls).toEqual([["x-apple.systempreferences:com.apple.preference.security?Privacy_Camera"]]);
    expect(f.askForMedia).toHaveBeenCalledTimes(1);
  });

  it("only opens supported Windows settings and never requests macOS access", async () => {
    const f = fixture("win32");
    for (const state of ["denied", "unknown", "not-determined", "restricted", "granted"] as const) {
      f.mediaStatus.mockReturnValue(state);
      expect((await f.permissions.requestCamera()).permissions[1]?.state).toBe(state);
    }
    await f.permissions.openSettings("notifications");
    await f.permissions.openSettings("microphone");
    for (const kind of ["full-disk-access", "accessibility", "screen", "files-folders", "automation", "local-network"]) {
      await expect(f.permissions.openSettings(kind)).rejects.toThrow("不支持");
    }
    await expect(f.permissions.openSettings("ms-settings:other")).rejects.toThrow("无效");
    expect(f.openExternal.mock.calls).toEqual([
      ...Array(3).fill(["ms-settings:privacy-webcam"]), ["ms-settings:notifications"], ["ms-settings:privacy-microphone"],
    ]);
    expect(f.askForMedia).not.toHaveBeenCalled();
    expect(f.permissions.status().canRevealApp).toBeUndefined();
  });

  it("leaves both Linux devices to the browser", async () => {
    const f = fixture("linux");
    expect((await f.permissions.requestCamera()).permissions.map(p => p.state)).toEqual(["unsupported", "unsupported"]);
    expect(f.mediaStatus).not.toHaveBeenCalled();
    expect(f.askForMedia).not.toHaveBeenCalled();
    expect(f.openExternal).not.toHaveBeenCalled();
  });

  it("reveals the actual app only for a trusted frame owning a packaged macOS runtime", async () => {
    const { permissions, app, askForMedia } = fixture();
    const origin = "http://127.0.0.1:8080", frame = { origin };
    const owner = { isDestroyed: () => false, webContents: { isDestroyed: () => false, mainFrame: frame } };
    const routes = new Map<string, (e: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
    configureDesktopSystemPermissionHandlers({
      permissions, owner: () => owner, rendererOrigin: () => origin,
      ipc: { handle: (key, fn) => routes.set(key, fn) } as Pick<IpcMain, "handle">,
    });
    const invoke = async (name: string, senderFrame = frame, ...args: unknown[]) =>
      routes.get(`kulo:system-permissions-${name}`)!({ sender: owner.webContents, senderFrame } as unknown as IpcMainInvokeEvent, ...args);
    for (const channel of ["reveal-app", "request-camera"]) {
      await expect(invoke(channel, { origin })).rejects.toThrow("无法从此页面");
      await expect(invoke(channel, frame, "/other.app")).rejects.toThrow("参数无效");
    }
    expect(askForMedia).not.toHaveBeenCalled();
    await invoke("request-camera");
    expect(askForMedia.mock.calls).toEqual([["camera"]]);
    await invoke("reveal-app");
    expect(app.showItemInFolder.mock.calls).toEqual([["/Example/Custom Name.app"]]);
    app.ownsRuntime.mockReturnValue(false);
    expect(permissions.status().canRevealApp).toBeUndefined();
    await expect(invoke("reveal-app")).rejects.toThrow("无法定位");
    app.ownsRuntime.mockReturnValue(true);
    app.packaged = false;
    await expect(invoke("reveal-app")).rejects.toThrow("无法定位");
    app.packaged = true;
    app.execPath = "/Example/Kulo";
    await expect(invoke("reveal-app")).rejects.toThrow("无法定位");
    expect(app.showItemInFolder).toHaveBeenCalledOnce();
  });
});
