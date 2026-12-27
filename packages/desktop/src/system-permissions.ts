import type { SystemPermissionSettingsKind, SystemPermissionState } from "@kulo/protocol";
import { registerTrustedIpc, type TrustedIpcBase } from "./desktop-fs.js";

export type DesktopPermissionSettingsKind = SystemPermissionSettingsKind;
export type DesktopPermissionState = Exclude<SystemPermissionState, "not-required">;
type MediaKind = "microphone" | "camera";
export interface DesktopMediaPermissions {
  platform: string; permissions: { kind: MediaKind; state: DesktopPermissionState }[]; canRevealApp?: true;
}

const PRIVACY = "x-apple.systempreferences:com.apple.preference.security?Privacy_";
const MAC_SETTINGS: Record<DesktopPermissionSettingsKind, string> = {
  microphone: `${PRIVACY}Microphone`, camera: `${PRIVACY}Camera`,
  accessibility: `${PRIVACY}Accessibility`, screen: `${PRIVACY}ScreenCapture`,
  "full-disk-access": `${PRIVACY}AllFiles`, "files-folders": `${PRIVACY}FilesAndFolders`,
  automation: `${PRIVACY}Automation`, "local-network": `${PRIVACY}LocalNetwork`,
  notifications: "x-apple.systempreferences:com.apple.Notifications-Settings.extension",
};
const WINDOWS_SETTINGS: Partial<Record<DesktopPermissionSettingsKind, string>> = {
  microphone: "ms-settings:privacy-microphone", camera: "ms-settings:privacy-webcam", notifications: "ms-settings:notifications",
};

export function createDesktopSystemPermissions(opts: {
  platform: NodeJS.Platform; mediaStatus(kind: MediaKind): Exclude<DesktopPermissionState, "unsupported">;
  askForMedia(kind: MediaKind): Promise<boolean>; openExternal(url: string): Promise<void>;
  app?: { packaged: boolean; execPath: string; ownsRuntime(): boolean; showItemInFolder(path: string): void };
}) {
  const { platform, app } = opts;
  const requests: Partial<Record<MediaKind, Promise<DesktopMediaPermissions>>> = {};
  const bundle = () => platform === "darwin" && app?.packaged && app.ownsRuntime()
    ? /^(\/.*\.app)\/Contents\/MacOS\/[^/]+$/.exec(app.execPath)?.[1] : undefined;
  const stateOf = (kind: MediaKind): DesktopPermissionState =>
    platform === "darwin" || platform === "win32" ? opts.mediaStatus(kind) : "unsupported";
  const status = (): DesktopMediaPermissions => ({
    platform, permissions: (["microphone", "camera"] as const).map((kind) => ({ kind, state: stateOf(kind) })),
    ...(bundle() ? { canRevealApp: true } : {}),
  });
  async function openSettings(value: unknown): Promise<void> {
    if (typeof value !== "string" || !Object.hasOwn(MAC_SETTINGS, value)) throw new Error("系统权限类型无效。");
    const kind = value as DesktopPermissionSettingsKind;
    const url = platform === "darwin" ? MAC_SETTINGS[kind] : platform === "win32" ? WINDOWS_SETTINGS[kind] : undefined;
    if (!url) throw new Error("此系统不支持打开该权限设置。");
    await opts.openExternal(url);
  }
  function request(kind: MediaKind) {
    return requests[kind] ??= (async () => {
      const state = stateOf(kind);
      if (state === "not-determined" && platform === "darwin") await opts.askForMedia(kind);
      else if (state === "denied" || state === "unknown" || state === "not-determined") await openSettings(kind);
      return status();
    })().finally(() => { delete requests[kind]; });
  }
  return {
    status, openSettings,
    requestMicrophone: () => request("microphone"),
    requestCamera: () => request("camera"),
    revealApp() {
      const path = bundle();
      if (!app || !path) throw new Error("无法定位运行此服务的 Kulo 应用，请在目标设备上检查。");
      app.showItemInFolder(path);
    },
  };
}

export function configureDesktopSystemPermissionHandlers(opts: TrustedIpcBase & { permissions: ReturnType<typeof createDesktopSystemPermissions> }): void {
  registerTrustedIpc({
    ...opts, denied: "无法从此页面管理系统权限。", invalidArgs: "系统权限参数无效。",
    routes: [
      { channel: "kulo:system-permissions-status", min: 0, max: 0, fn: () => opts.permissions.status() },
      { channel: "kulo:system-permissions-request-microphone", min: 0, max: 0, fn: () => opts.permissions.requestMicrophone() },
      { channel: "kulo:system-permissions-request-camera", min: 0, max: 0, fn: () => opts.permissions.requestCamera() },
      { channel: "kulo:system-permissions-reveal-app", min: 0, max: 0, fn: () => opts.permissions.revealApp() },
      { channel: "kulo:system-permissions-open-settings", min: 1, max: 1, fn: (_e, kind) => opts.permissions.openSettings(kind) },
    ],
  });
}
