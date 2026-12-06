import { useCallback, useEffect, useState } from "react";
import { translate as t } from "../../kulo-i18n";
import { DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES, useDesktopPreferences, type DesktopNotificationPreferences, type DesktopPreferencesBridge, type DesktopPreferencesState } from "../settings/desktop-preferences";

export type NotificationPreferences = DesktopNotificationPreferences;
export const DEFAULT_NOTIFICATION_PREFERENCES: Readonly<NotificationPreferences> = DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES;
export const NOTIFICATION_PREFERENCES_STORAGE_KEY = "kulo:notification-preferences";

type BrowserNotificationPermission = "granted" | "denied" | "default" | "unsupported";
const browserListeners = new Set<() => void>();
const notifyBrowserListeners = () => { for (const listener of browserListeners) listener(); };

const readPermission = (): BrowserNotificationPermission => {
  if (typeof Notification === "undefined") return "unsupported";
  const p = Notification.permission;
  return p === "granted" || p === "denied" || p === "default" ? p : "unsupported";
};

async function requestPermission(): Promise<BrowserNotificationPermission> {
  if (typeof Notification === "undefined") return "unsupported";
  if (Notification.permission === "granted" || Notification.permission === "denied") return Notification.permission;
  try {
    const res = await Notification.requestPermission();
    return res === "granted" || res === "denied" || res === "default" ? res : "unsupported";
  } catch {
    return readPermission();
  }
}

export function parseNotificationPreferences(raw: string | null): NotificationPreferences {
  if (!raw) return { ...DEFAULT_NOTIFICATION_PREFERENCES };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ...DEFAULT_NOTIFICATION_PREFERENCES };
    const r = parsed as Record<string, unknown>;
    return {
      enabled: typeof r.enabled === "boolean" ? r.enabled : DEFAULT_NOTIFICATION_PREFERENCES.enabled,
      sound: typeof r.sound === "boolean" ? r.sound : DEFAULT_NOTIFICATION_PREFERENCES.sound,
      badge: typeof r.badge === "boolean" ? r.badge : DEFAULT_NOTIFICATION_PREFERENCES.badge,
    };
  } catch {
    return { ...DEFAULT_NOTIFICATION_PREFERENCES };
  }
}

export function readBrowserNotificationPreferences(): { preferences: NotificationPreferences; error: string | null } {
  if (typeof localStorage === "undefined") return { preferences: { ...DEFAULT_NOTIFICATION_PREFERENCES }, error: null };
  try {
    return { preferences: parseNotificationPreferences(localStorage.getItem(NOTIFICATION_PREFERENCES_STORAGE_KEY)), error: null };
  } catch {
    return { preferences: { ...DEFAULT_NOTIFICATION_PREFERENCES }, error: t("无法读取通知设置，请检查浏览器存储权限。", "Cannot read notification settings. Check browser storage permissions.") };
  }
}

export function saveBrowserNotificationPreferences(patch: Partial<NotificationPreferences>): { preferences: NotificationPreferences; error: string | null } {
  const cur = readBrowserNotificationPreferences().preferences;
  const next: NotificationPreferences = { enabled: patch.enabled ?? cur.enabled, sound: patch.sound ?? cur.sound, badge: patch.badge ?? cur.badge };
  if (typeof localStorage === "undefined") {
    notifyBrowserListeners();
    return { preferences: next, error: null };
  }
  try {
    localStorage.setItem(NOTIFICATION_PREFERENCES_STORAGE_KEY, JSON.stringify(next));
    notifyBrowserListeners();
    return { preferences: next, error: null };
  } catch {
    return { preferences: cur, error: t("无法保存通知设置，请检查浏览器存储权限。", "Cannot save notification settings. Check browser storage permissions.") };
  }
}

export interface NotificationPreferencesState {
  isDesktop: boolean; loading: boolean; saving: boolean; preferences: NotificationPreferences;
  ready: boolean; error: string | null; browserPermission: BrowserNotificationPermission;
  setEnabled(enabled: boolean): Promise<void>; setSound(sound: boolean): Promise<void>;
  setBadge(badge: boolean): Promise<void>; retry(): Promise<void>;
}

export function useNotificationPreferences(
  options?: DesktopPreferencesBridge | { bridge?: DesktopPreferencesBridge; desktop?: DesktopPreferencesState },
): NotificationPreferencesState {
  const bridgeOverride = options && "get" in options ? options : options?.bridge;
  const externalDesktop = options && !("get" in options) ? options.desktop : undefined;
  const ownedDesktop = useDesktopPreferences(externalDesktop ? undefined : bridgeOverride);
  const desktop = externalDesktop ?? ownedDesktop;
  const [browserState, setBrowserState] = useState(() => desktop.supported ? { preferences: { ...DEFAULT_NOTIFICATION_PREFERENCES }, error: null as string | null } : readBrowserNotificationPreferences());
  const [browserPermission, setBrowserPermission] = useState<BrowserNotificationPermission>(() => (desktop.supported ? "granted" : readPermission()));

  useEffect(() => {
    if (desktop.supported) return;
    const sync = () => {
      setBrowserState(readBrowserNotificationPreferences());
      setBrowserPermission(readPermission());
    };
    const onStorage = (e: StorageEvent) => { if (e.key === null || e.key === NOTIFICATION_PREFERENCES_STORAGE_KEY) sync(); };
    const onFocus = () => setBrowserPermission(readPermission());
    browserListeners.add(sync);
    window.addEventListener("storage", onStorage);
    window.addEventListener("focus", onFocus);
    return () => {
      browserListeners.delete(sync);
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("focus", onFocus);
    };
  }, [desktop.supported]);

  const setPatch = useCallback(async (patch: Partial<NotificationPreferences>) => {
    if (desktop.supported) return void (await desktop.setNotifications(patch));
    setBrowserState(saveBrowserNotificationPreferences(patch));
  }, [desktop]);

  const setEnabled = useCallback(async (enabled: boolean) => {
    await setPatch({ enabled });
    if (!desktop.supported) setBrowserPermission(enabled && readPermission() === "default" ? await requestPermission() : readPermission());
  }, [desktop.supported, setPatch]);

  const setSound = useCallback((sound: boolean) => setPatch({ sound }), [setPatch]);
  const setBadge = useCallback((badge: boolean) => setPatch({ badge }), [setPatch]);
  const retry = useCallback(async () => {
    if (desktop.supported) await desktop.retry();
    else setBrowserState(readBrowserNotificationPreferences());
  }, [desktop]);

  return {
    isDesktop: desktop.supported, loading: desktop.supported ? desktop.loading : false, saving: desktop.supported ? desktop.saving : false,
    preferences: desktop.supported ? (desktop.preferences?.notifications ?? { ...DEFAULT_NOTIFICATION_PREFERENCES }) : browserState.preferences,
    ready: desktop.supported ? desktop.preferences !== null : true, error: desktop.supported ? desktop.error : browserState.error,
    browserPermission: desktop.supported ? "granted" : browserPermission, setEnabled, setSound, setBadge, retry,
  };
}
