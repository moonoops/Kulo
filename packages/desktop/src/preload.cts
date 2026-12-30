import { contextBridge, ipcRenderer } from "electron";
import type { DesktopAppCommand } from "./desktop-menu.js";
import type { DesktopPickDirectoryOptions } from "./directory-picker.js";
import type { DesktopPreferences, DesktopPreferencesPatch } from "./desktop-preferences.js";
import type { DesktopNotificationPayload } from "./notifications.js";
import type { DesktopMediaPermissions, DesktopPermissionSettingsKind } from "./system-permissions.js";

const PREF = "kulo:desktop-preferences-", PERM = "kulo:system-permissions-", UPD = "kulo:desktop-updater-";
const APP_COMMANDS = new Set<string>(
  "new-topic open-settings search-conversations find-in-conversation toggle-left-panel toggle-right-panel open-main-chat stop-generation copy-last-reply save-active".split(" "),
);
function parsePrefs(v: unknown): DesktopPreferences | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const r = v as Record<string, unknown>, n = r.notifications as Record<string, unknown> | undefined;
  if (typeof r.backgroundRunning !== "boolean" || !n || typeof n !== "object" || Array.isArray(n)) return null;
  if (typeof n.enabled !== "boolean" || typeof n.sound !== "boolean" || typeof n.badge !== "boolean") return null;
  const autoUpdate = typeof r.autoUpdate === "boolean" ? r.autoUpdate : true;
  const locale = r.locale === "zh-CN" || r.locale === "en" ? r.locale : undefined;
  return { backgroundRunning: r.backgroundRunning, autoUpdate, notifications: { enabled: n.enabled, sound: n.sound, badge: n.badge }, ...(locale ? { locale } : {}) };
}
async function invoke<T>(ch: string, label: string, ...args: unknown[]): Promise<T> {
  try { return await ipcRenderer.invoke(ch, ...args) as T; }
  catch (e) {
    throw new Error(e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "") : `${label}失败，请重试。`);
  }
}
function listen<T>(ch: string, parse: (v: unknown) => T | null, cb: (v: T) => void): () => void {
  if (typeof cb !== "function") return () => {};
  const fn = (_e: Electron.IpcRendererEvent, v: unknown) => { const out = parse(v); if (out !== null) cb(out); };
  ipcRenderer.on(ch, fn);
  return () => { ipcRenderer.removeListener(ch, fn); };
}

if (process.isMainFrame) {
  contextBridge.exposeInMainWorld("kuloDesktop", {
    ready: (): Promise<void> => ipcRenderer.invoke("kulo:ui-ready"),
    onStopSharing: (cb: () => void) => listen<void>("kulo:stop-sharing", () => undefined, cb),
    onCommand: (cb: (cmd: DesktopAppCommand) => void) =>
      listen("kulo:app-command", (c) => (typeof c === "string" && APP_COMMANDS.has(c) ? (c as DesktopAppCommand) : null), cb),
    openFile: (id: string, target: "default" | "browser") => invoke<void>("kulo:open-file", "文件操作", id, target),
    revealFile: (id: string) => invoke<void>("kulo:reveal-file", "打开所在文件夹", id),
    saveFile: (id: string) => invoke<"saved" | "canceled">("kulo:save-file", "文件操作", id),
    saveProtectedData: (kind: "key" | "backup", version: string, rotate: boolean) =>
      invoke<"saved" | "canceled">("kulo:save-protected-data", "保存文件", kind, version, rotate),
    pickDirectory: (opts?: DesktopPickDirectoryOptions) =>
      opts === undefined ? invoke<string | null>("kulo:pick-directory", "目录选择") : invoke<string | null>("kulo:pick-directory", "目录选择", opts),
    notify: (payload: DesktopNotificationPayload): Promise<boolean> => ipcRenderer.invoke("kulo:notify", payload),
    invalidateNotifications: (change: string | number | null): Promise<void> => ipcRenderer.invoke("kulo:notifications-invalidate", change),
    setBadge: (count: number | boolean): Promise<void> => ipcRenderer.invoke("kulo:badge-set", count),
    onNotificationOpen: (cb: (target: { topicId: string; eventId?: string }) => void) =>
      listen("kulo:notification-open", (p) => {
        if (!p || typeof p !== "object" || Array.isArray(p)) return null;
        const { topicId, eventId } = p as Record<string, unknown>;
        if (typeof topicId !== "string" || !/^[a-zA-Z0-9_-]{1,120}$/.test(topicId)) return null;
        return typeof eventId === "string" && /^[a-zA-Z0-9_.:-]{1,160}$/.test(eventId) ? { topicId, eventId } : { topicId };
      }, cb),
    preferences: {
      get: () => invoke<DesktopPreferences>(`${PREF}get`, "桌面偏好操作"),
      set: (patch: DesktopPreferencesPatch) => invoke<DesktopPreferences>(`${PREF}set`, "桌面偏好操作", patch),
      onChange: (cb: (prefs: DesktopPreferences) => void) => listen(`${PREF}changed`, parsePrefs, cb),
    },
    systemPermissions: {
      status: () => invoke<DesktopMediaPermissions>(`${PERM}status`, "系统权限操作"),
      requestMicrophone: () => invoke<DesktopMediaPermissions>(`${PERM}request-microphone`, "系统权限操作"),
      requestCamera: () => invoke<DesktopMediaPermissions>(`${PERM}request-camera`, "系统权限操作"),
      revealApp: () => invoke<void>(`${PERM}reveal-app`, "定位 Kulo"),
      openSettings: (kind: DesktopPermissionSettingsKind) => invoke<void>(`${PERM}open-settings`, "系统权限操作", kind),
    },
    updater: {
      getStatus: () => invoke<Record<string, unknown>>(`${UPD}status`, "更新状态查询"),
      check: () => invoke<Record<string, unknown>>(`${UPD}check`, "检查更新"),
      download: () => invoke<Record<string, unknown>>(`${UPD}download`, "下载更新"),
      applyAndRestart: () => invoke<void>(`${UPD}apply`, "应用更新"),
      onChange: (cb: (status: Record<string, unknown>) => void) =>
        listen(`${UPD}changed`, (v) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null), cb),
    },
  });
}
