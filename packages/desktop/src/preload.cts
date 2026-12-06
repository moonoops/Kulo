import { contextBridge, ipcRenderer } from "electron";
import type { DesktopAppCommand } from "./desktop-menu.js";
import type { DesktopPickDirectoryOptions } from "./directory-picker.js";
import type { DesktopPreferences, DesktopPreferencesPatch } from "./desktop-preferences.js";
import type { DesktopNotificationPayload } from "./notifications.js";
import type { DesktopMicrophonePermissions, DesktopPermissionSettingsKind } from "./system-permissions.js";

const APP_COMMANDS: Record<DesktopAppCommand, true> = {
  "new-topic": true, "open-settings": true, "search-conversations": true,
  "find-in-conversation": true, "toggle-left-panel": true, "toggle-right-panel": true,
  "open-main-chat": true, "stop-generation": true, "copy-last-reply": true, "save-active": true,
};

function parsePrefs(v: unknown): DesktopPreferences | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const r = v as Record<string, unknown>;
  if (typeof r.backgroundRunning !== "boolean") return null;
  if (!r.notifications || typeof r.notifications !== "object" || Array.isArray(r.notifications)) return null;
  const n = r.notifications as Record<string, unknown>;
  if (typeof n.enabled !== "boolean" || typeof n.sound !== "boolean" || typeof n.badge !== "boolean") return null;
  const locale = r.locale === "zh-CN" || r.locale === "en" ? r.locale : undefined;
  return {
    backgroundRunning: r.backgroundRunning,
    notifications: { enabled: n.enabled, sound: n.sound, badge: n.badge },
    ...(locale ? { locale } : {}),
  };
}

async function invoke<T>(channel: string, label: string, ...args: unknown[]): Promise<T> {
  try { return await ipcRenderer.invoke(channel, ...args) as T; }
  catch (e) {
    const msg = e instanceof Error
      ? e.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "")
      : `${label}失败，请重试。`;
    throw new Error(msg);
  }
}

function listen<T>(channel: string, parse: (v: unknown) => T | null, cb: (v: T) => void): () => void {
  if (typeof cb !== "function") return () => {};
  const fn = (_e: Electron.IpcRendererEvent, v: unknown) => {
    const out = parse(v);
    if (out !== null) cb(out);
  };
  ipcRenderer.on(channel, fn);
  return () => { ipcRenderer.removeListener(channel, fn); };
}

if (process.isMainFrame) {
  contextBridge.exposeInMainWorld("kuloDesktop", {
    ready: (): Promise<void> => ipcRenderer.invoke("kulo:ui-ready"),
    onCommand: (cb: (cmd: DesktopAppCommand) => void) =>
      listen("kulo:app-command", (c) => (typeof c === "string" && Object.hasOwn(APP_COMMANDS, c) ? (c as DesktopAppCommand) : null), cb),
    openFile: (id: string, target: "default" | "browser"): Promise<void> => invoke("kulo:open-file", "文件操作", id, target),
    saveFile: (id: string): Promise<"saved" | "canceled"> => invoke("kulo:save-file", "文件操作", id),
    pickDirectory: (opts?: DesktopPickDirectoryOptions): Promise<string | null> =>
      opts === undefined ? invoke("kulo:pick-directory", "目录选择") : invoke("kulo:pick-directory", "目录选择", opts),
    notify: (payload: DesktopNotificationPayload): Promise<boolean> => ipcRenderer.invoke("kulo:notify", payload),
    setBadge: (count: number | boolean): Promise<void> => ipcRenderer.invoke("kulo:badge-set", count),
    onNotificationOpen: (cb: (target: { topicId: string }) => void) =>
      listen("kulo:notification-open", (p) => {
        if (!p || typeof p !== "object" || Array.isArray(p)) return null;
        const topicId = (p as { topicId?: unknown }).topicId;
        return typeof topicId === "string" && /^[a-zA-Z0-9_-]{1,120}$/.test(topicId) ? { topicId } : null;
      }, cb),
    preferences: {
      get: (): Promise<DesktopPreferences> => invoke("kulo:desktop-preferences-get", "桌面偏好操作"),
      set: (patch: DesktopPreferencesPatch): Promise<DesktopPreferences> => invoke("kulo:desktop-preferences-set", "桌面偏好操作", patch),
      onChange: (cb: (prefs: DesktopPreferences) => void) => listen("kulo:desktop-preferences-changed", parsePrefs, cb),
    },
    systemPermissions: {
      status: (): Promise<DesktopMicrophonePermissions> => invoke("kulo:system-permissions-status", "系统权限操作"),
      requestMicrophone: (): Promise<DesktopMicrophonePermissions> => invoke("kulo:system-permissions-request-microphone", "系统权限操作"),
      openSettings: (kind: DesktopPermissionSettingsKind): Promise<void> => invoke("kulo:system-permissions-open-settings", "系统权限操作", kind),
    },
  });
}
