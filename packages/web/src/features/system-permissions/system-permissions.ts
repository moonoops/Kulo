import { isDesktopSystemPermissions } from "@kulo/protocol";
import type * as P from "@kulo/protocol";
import { apiRequest } from "../../kulo-api";
import { translate as t } from "../../kulo-i18n";

export type SystemPermissionEntry = { id: string; kind: P.SystemPermissionKind; envId?: string };
export type MediaKind = "microphone" | "camera";
export type ClientPermissions = { platform: string; permissions: P.SystemPermissionStatus[]; canRevealApp?: true };
export interface DesktopSystemPermissionBridge {
  status(): Promise<ClientPermissions>;
  requestMicrophone(): Promise<ClientPermissions>;
  requestCamera?(): Promise<ClientPermissions>;
  openSettings(kind: P.SystemPermissionSettingsKind): Promise<void>;
  revealApp?(): Promise<void>;
}

const observedMedia: Partial<Record<MediaKind, boolean>> = {};
export const noteMicrophoneAccess = (allowed: boolean) => { observedMedia.microphone = allowed; };
export const desktopSystemPermissionBridge = (): DesktopSystemPermissionBridge | undefined => (typeof window === "undefined" ? undefined : window.kuloDesktop?.systemPermissions);
export const requestSystemPermissionHelp = (detail: Omit<SystemPermissionEntry, "id">) => { window.dispatchEvent(new CustomEvent("kulo:system-permission-help", { detail })); };

function nativeMedia(snapshot: ClientPermissions | undefined, kind: MediaKind) {
  const item = snapshot?.permissions.find((p) => p.kind === kind);
  if (!item || item.state === "unsupported") return undefined;
  return item;
}

async function readBrowserMedia(kind: MediaKind): Promise<P.SystemPermissionStatus> {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia || (typeof window !== "undefined" && !window.isSecureContext)) {
    return { kind, state: "unsupported", detail: t("请使用 HTTPS 或本机地址访问", "Use HTTPS or a localhost address") };
  }
  const observed = (): P.SystemPermissionStatus => ({ kind, state: observedMedia[kind] === true ? "granted" : "unknown" });
  if (!navigator.permissions?.query) return observed();
  try {
    const { state } = await navigator.permissions.query({ name: kind as PermissionName });
    return { kind, state: state === "prompt" ? "not-determined" : state === "granted" && observedMedia[kind] === false ? "unknown" : state };
  } catch (cause) {
    if (cause instanceof TypeError || (cause instanceof DOMException && cause.name === "NotSupportedError")) return observed();
    throw cause;
  }
}

export async function readClientPermissions(): Promise<ClientPermissions> {
  const snapshot = await desktopSystemPermissionBridge()?.status();
  const permissions = await Promise.all((["microphone", "camera"] as const).map(async (kind) =>
    nativeMedia(snapshot, kind) ?? readBrowserMedia(kind)));
  if (snapshot?.platform === "darwin" || snapshot?.platform === "win32" || (snapshot?.platform === "linux" && window.kuloDesktop?.notify)) {
    permissions.push({ kind: "notifications", state: "unknown" });
  } else if (!snapshot && typeof Notification !== "undefined" && window.isSecureContext) {
    permissions.push({ kind: "notifications", state: Notification.permission === "default" ? "not-determined" : Notification.permission });
  }
  return { platform: snapshot?.platform ?? "browser", permissions, canRevealApp: snapshot?.canRevealApp };
}

export async function readMicrophonePermission(): Promise<P.SystemPermissionStatus> {
  return nativeMedia(await desktopSystemPermissionBridge()?.status(), "microphone") ?? readBrowserMedia("microphone");
}

export async function authorizeMedia(kind: MediaKind): Promise<P.SystemPermissionStatus> {
  const desktop = desktopSystemPermissionBridge();
  if (desktop && nativeMedia(await desktop.status(), kind)) {
    const result = kind === "microphone" ? await desktop.requestMicrophone() : await desktop.requestCamera?.();
    const item = nativeMedia(result, kind);
    if (!item) throw new Error(t("未能读取权限状态，请更新桌面端后重试", "Could not read permission status. Update the desktop app and retry."));
    return item;
  }
  const current = await readBrowserMedia(kind);
  if (current.state === "unsupported") throw new Error(current.detail);
  if (current.state === "denied" || current.state === "restricted") throw new Error(t("请在浏览器的网站设置或系统隐私设置中允许访问", "Allow access in site or system privacy settings"));
  let stream: MediaStream | undefined;
  try {
    stream = await navigator.mediaDevices.getUserMedia(kind === "microphone" ? { audio: true } : { video: true });
    observedMedia[kind] = true;
    return { kind, state: "granted" };
  } catch (cause) {
    observedMedia[kind] = false;
    throw cause;
  } finally { stream?.getTracks().forEach((track) => track.stop()); }
}

export const authorizeMicrophone = () => authorizeMedia("microphone");

export async function authorizeNotifications() {
  const desktop = desktopSystemPermissionBridge();
  if (desktop) {
    const { platform } = await desktop.status();
    const shown = await window.kuloDesktop?.notify?.({
      title: "Kulo", body: t("这是一条本机测试通知。", "This is a local test notification."), force: true,
    });
    if (platform !== "linux") return desktop.openSettings("notifications");
    if (shown === false) throw new Error(t("桌面通知服务不可用，请检查系统通知设置。", "Desktop notifications are unavailable. Check system settings."));
    return;
  }
  if (typeof Notification === "undefined" || Notification.permission === "denied") {
    throw new Error(t("请在浏览器的网站设置中允许通知", "Allow notifications in site settings"));
  }
  await Notification.requestPermission();
}

async function fetchDesktopPermissions(path: string, init: Parameters<typeof apiRequest>[1]): Promise<P.DesktopSystemPermissions> {
  const snapshot: unknown = await apiRequest(path, init);
  if (!isDesktopSystemPermissions(snapshot) || (init?.method === "POST") !== (snapshot.guide !== undefined)) throw new Error(t("设备返回了无效的权限状态，请更新设备端后重试", "The device returned invalid permission status. Update the device and retry"));
  return snapshot;
}

export const readDesktopPermissions = (envId: string, signal?: AbortSignal) => fetchDesktopPermissions(`/api/envs/${encodeURIComponent(envId)}/system-permissions`, { signal });
export const guideDesktopPermissions = (envId: string, kind: P.DesktopPermissionKind, signal?: AbortSignal) =>
  fetchDesktopPermissions(`/api/envs/${encodeURIComponent(envId)}/system-permissions/guide`, { method: "POST", body: { kind }, signal });

export async function openNativeAppPermissionSettings(kind: P.NativeAppPermissionKind, options: { localHost?: boolean } = {}): Promise<"opened" | "remote"> {
  if (options.localHost !== true) return "remote";
  const desktop = desktopSystemPermissionBridge();
  let desktopErr: unknown;
  if (desktop) {
    try {
      await desktop.openSettings(kind);
      return "opened";
    } catch (err) { desktopErr = err; }
  }
  try {
    await apiRequest<{ ok: true }>("/api/connections/permission-settings", { method: "POST", body: { kind } });
    return "opened";
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "connection_permission_settings_remote") return "remote";
    throw desktopErr ?? err;
  }
}
