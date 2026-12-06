import type { IpcMain } from "electron";
import type { SystemPermissionKind, SystemPermissionSettingsKind, SystemPermissionState } from "@kulo/protocol";
import { registerTrustedIpc, type TrustedIpcOwner } from "./desktop-fs.js";

export type DesktopPermissionKind = SystemPermissionKind;
export type DesktopPermissionSettingsKind = SystemPermissionSettingsKind;
export type DesktopPermissionState = SystemPermissionState;
export interface DesktopMicrophonePermissions {
  platform: string; permissions: { kind: "microphone"; state: DesktopPermissionState }[];
}

const PRIVACY = "x-apple.systempreferences:com.apple.preference.security?Privacy_";
const SETTINGS_URLS: Record<DesktopPermissionSettingsKind, string> = {
  microphone: `${PRIVACY}Microphone`, accessibility: `${PRIVACY}Accessibility`,
  screen: `${PRIVACY}ScreenCapture`, "full-disk-access": `${PRIVACY}AllFiles`,
  automation: `${PRIVACY}Automation`, "local-network": `${PRIVACY}LocalNetwork`,
  notifications: "x-apple.systempreferences:com.apple.Notifications-Settings.extension",
};

export function createDesktopSystemPermissions(opts: {
  platform: NodeJS.Platform; microphoneStatus(): Exclude<DesktopPermissionState, "unsupported">;
  askForMicrophone(): Promise<boolean>; openExternal(url: string): Promise<void>;
}) {
  let requesting: Promise<DesktopMicrophonePermissions> | undefined;
  const status = (): DesktopMicrophonePermissions => ({
    platform: opts.platform,
    permissions: [{ kind: "microphone", state: opts.platform === "darwin" ? opts.microphoneStatus() : "unsupported" }],
  });
  async function openSettings(value: unknown): Promise<void> {
    if (typeof value !== "string" || !Object.hasOwn(SETTINGS_URLS, value)) throw new Error("系统权限类型无效。");
    if (opts.platform !== "darwin") throw new Error("此系统不支持打开 macOS 权限设置。");
    await opts.openExternal(SETTINGS_URLS[value as DesktopPermissionSettingsKind]);
  }
  async function runRequest(): Promise<DesktopMicrophonePermissions> {
    const state = status().permissions[0]!.state;
    if (state === "denied") await openSettings("microphone");
    else if (state === "not-determined") await opts.askForMicrophone();
    return status();
  }
  return {
    status, openSettings,
    requestMicrophone: (): Promise<DesktopMicrophonePermissions> =>
      requesting ??= runRequest().finally(() => { requesting = undefined; }),
  };
}

export function configureDesktopSystemPermissionHandlers(opts: {
  ipc: Pick<IpcMain, "handle">; permissions: ReturnType<typeof createDesktopSystemPermissions>;
  owner(): TrustedIpcOwner | undefined; rendererOrigin(): string | undefined;
}): void {
  registerTrustedIpc({
    ipc: opts.ipc, owner: opts.owner, rendererOrigin: opts.rendererOrigin,
    denied: "无法从此页面管理系统权限。", invalidArgs: "系统权限参数无效。",
    routes: [
      { channel: "kulo:system-permissions-status", min: 0, max: 0, fn: () => opts.permissions.status() },
      { channel: "kulo:system-permissions-request-microphone", min: 0, max: 0, fn: () => opts.permissions.requestMicrophone() },
      { channel: "kulo:system-permissions-open-settings", min: 1, max: 1, fn: (_e, kind) => opts.permissions.openSettings(kind) },
    ],
  });
}
