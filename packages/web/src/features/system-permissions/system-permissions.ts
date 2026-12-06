import { isDesktopSystemPermissions } from "@kulo/protocol";
import type * as P from "@kulo/protocol";
import { apiRequest } from "../../kulo-api";
import { translate as t } from "../../kulo-i18n";

export type SystemPermissionEntry = { id: string; kind: P.SystemPermissionKind; envId?: string };
export interface DesktopSystemPermissionBridge {
  status(): Promise<{ platform: string; permissions: P.SystemPermissionStatus[] }>;
  requestMicrophone(): Promise<{ platform: string; permissions: P.SystemPermissionStatus[] }>;
  openSettings(kind: P.SystemPermissionSettingsKind): Promise<void>;
}

let observedMicrophoneAccess: boolean | undefined;
export const noteMicrophoneAccess = (allowed: boolean) => { observedMicrophoneAccess = allowed; };
export const desktopSystemPermissionBridge = (): DesktopSystemPermissionBridge | undefined => (typeof window === "undefined" ? undefined : window.kuloDesktop?.systemPermissions);
export const requestSystemPermissionHelp = (detail: Omit<SystemPermissionEntry, "id">) => { window.dispatchEvent(new CustomEvent("kulo:system-permission-help", { detail })); };

function micFromSnapshot(snapshot: { permissions: P.SystemPermissionStatus[] }): P.SystemPermissionStatus {
  const perm = snapshot.permissions.find((item) => item.kind === "microphone");
  if (!perm) throw new Error(t("未能读取麦克风权限状态", "Could not read microphone permission status"));
  return perm;
}

async function desktopMicIfSupported(desktop: DesktopSystemPermissionBridge | undefined) {
  if (!desktop) return undefined;
  const snapshot = await desktop.status();
  const mic = micFromSnapshot(snapshot);
  return snapshot.platform === "darwin" || mic.state !== "unsupported" ? mic : undefined;
}

export async function readMicrophonePermission(): Promise<P.SystemPermissionStatus> {
  const desktopMic = await desktopMicIfSupported(desktopSystemPermissionBridge());
  if (desktopMic) return desktopMic;
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia || (typeof window !== "undefined" && !window.isSecureContext)) {
    return { kind: "microphone", state: "unsupported", detail: t("请使用 HTTPS 或本机地址访问", "Use HTTPS or a localhost address") };
  }
  const observed = (): P.SystemPermissionStatus => ({ kind: "microphone", state: observedMicrophoneAccess === true ? "granted" : "unknown" });
  if (!navigator.permissions?.query) return observed();
  try {
    const status = await navigator.permissions.query({ name: "microphone" as PermissionName });
    const state = status.state === "prompt" ? "not-determined" : status.state === "granted" && observedMicrophoneAccess === false ? "unknown" : status.state;
    return { kind: "microphone", state };
  } catch (cause) {
    if (cause instanceof TypeError || (cause instanceof DOMException && cause.name === "NotSupportedError")) return observed();
    throw cause;
  }
}

export async function authorizeMicrophone(): Promise<P.SystemPermissionStatus> {
  const desktop = desktopSystemPermissionBridge();
  if (await desktopMicIfSupported(desktop)) return micFromSnapshot(await desktop!.requestMicrophone());
  const current = await readMicrophonePermission();
  if (current.state === "unsupported") throw new Error(current.detail);
  if (current.state === "denied" || current.state === "restricted") throw new Error(t("请在浏览器的网站设置中允许麦克风访问", "Allow microphone access in your browser's site settings"));
  let stream: MediaStream | undefined;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    noteMicrophoneAccess(true);
    return { kind: "microphone", state: "granted" };
  } catch (cause) {
    noteMicrophoneAccess(false);
    throw cause;
  } finally {
    stream?.getTracks().forEach((track) => track.stop());
  }
}

async function fetchDesktopPermissions(path: string, init: Parameters<typeof apiRequest>[1]): Promise<P.DesktopSystemPermissions> {
  const snapshot: unknown = await apiRequest(path, init);
  if (!isDesktopSystemPermissions(snapshot)) throw new Error(t("设备返回了无效的权限状态，请更新设备端后重试", "The device returned invalid permission status. Update the device and retry"));
  return snapshot;
}

export const readDesktopPermissions = (envId: string, signal?: AbortSignal) => fetchDesktopPermissions(`/api/envs/${encodeURIComponent(envId)}/system-permissions`, { signal });
export const guideDesktopPermissions = (envId: string, kind: "accessibility" | "screen", signal?: AbortSignal) =>
  fetchDesktopPermissions(`/api/envs/${encodeURIComponent(envId)}/system-permissions/guide`, { method: "POST", body: { kind }, signal });

const isRemoteErr = (err: unknown) => Boolean(err && typeof err === "object" && "code" in err && err.code === "connection_permission_settings_remote");

export async function openNativeAppPermissionSettings(kind: P.NativeAppPermissionKind, options: { localHost?: boolean } = {}): Promise<"opened" | "remote"> {
  if (options.localHost !== true) return "remote";
  const desktop = desktopSystemPermissionBridge();
  const openViaHub = () => apiRequest<{ ok: true }>("/api/connections/permission-settings", { method: "POST", body: { kind } });
  let desktopErr: unknown;
  if (desktop) {
    try {
      await desktop.openSettings(kind);
      return "opened";
    } catch (err) {
      desktopErr = err;
    }
  }
  try {
    await openViaHub();
    return "opened";
  } catch (err) {
    if (isRemoteErr(err)) return "remote";
    throw desktopErr ?? err;
  }
}
