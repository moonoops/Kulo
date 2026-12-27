import { useCallback, useEffect, useRef, useState } from "react";
import { translate as t, type KuloLanguage } from "../../kulo-i18n";

export interface DesktopNotificationPreferences { enabled: boolean; sound: boolean; badge: boolean }
export interface DesktopPreferences { backgroundRunning: boolean; autoUpdate: boolean; notifications: DesktopNotificationPreferences; locale?: KuloLanguage }
export interface DesktopPreferencesPatch { backgroundRunning?: boolean; autoUpdate?: boolean; notifications?: Partial<DesktopNotificationPreferences>; locale?: KuloLanguage }
export const DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES: Readonly<DesktopNotificationPreferences> = Object.freeze({ enabled: true, sound: false, badge: true });

type RawPrefs = Omit<DesktopPreferences, "notifications" | "autoUpdate"> & { autoUpdate?: boolean; notifications?: Partial<DesktopNotificationPreferences> };
export interface DesktopPreferencesBridge {
  get(): Promise<RawPrefs>;
  set(patch: DesktopPreferencesPatch): Promise<RawPrefs>;
  onChange?(listener: (preferences: RawPrefs) => void): () => void;
}
export interface DesktopPreferencesState {
  supported: boolean; loading: boolean; saving: boolean; preferences: DesktopPreferences | null; error: string | null;
  setBackgroundRunning(enabled: boolean): Promise<void>;
  setAutoUpdate(enabled: boolean): Promise<void>;
  setNotifications(patch: Partial<DesktopNotificationPreferences>): Promise<void>;
  retry(): Promise<void>;
}

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const invalidErr = () => new Error(t("桌面客户端返回了无效的偏好配置。", "Desktop app returned invalid preferences."));
const errMsg = (zh: string, en: string) => t(`无法${zh}设置，请重试。`, `Cannot ${en}. Try again.`);
const localSubs = new Map<DesktopPreferencesBridge, Set<(prefs: DesktopPreferences) => void>>();

export const desktopPreferencesBridge = (): DesktopPreferencesBridge | undefined =>
  typeof window === "undefined" ? undefined : window.kuloDesktop?.preferences;

export function normalizeDesktopPreferences(value: unknown): DesktopPreferences {
  if (!isObj(value) || typeof value.backgroundRunning !== "boolean") throw invalidErr();
  const notifications: DesktopNotificationPreferences = { ...DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES };
  if (value.notifications !== undefined) {
    if (!isObj(value.notifications)) throw invalidErr();
    for (const k of ["enabled", "sound", "badge"] as const) {
      const v = value.notifications[k];
      if (v === undefined) continue;
      if (typeof v !== "boolean") throw invalidErr();
      notifications[k] = v;
    }
  }
  if (value.autoUpdate !== undefined && typeof value.autoUpdate !== "boolean") throw invalidErr();
  const { locale } = value;
  if (locale !== undefined && locale !== "zh-CN" && locale !== "en") throw invalidErr();
  return { backgroundRunning: value.backgroundRunning, autoUpdate: value.autoUpdate ?? true, notifications, ...(locale ? { locale } : {}) };
}

export function useDesktopPreferences(bridgeOverride?: DesktopPreferencesBridge): DesktopPreferencesState {
  const bridge = bridgeOverride ?? desktopPreferencesBridge();
  const [st, setSt] = useState<{ loading: boolean; saving: boolean; preferences: DesktopPreferences | null; error: string | null }>({
    loading: Boolean(bridge), saving: false, preferences: null, error: null,
  });
  const r = useRef({ mounted: true, saving: false, failed: null as DesktopPreferencesPatch | null, ver: 0 });

  const run = useCallback(async (work: () => Promise<RawPrefs>, fallback: string, patch?: DesktopPreferencesPatch) => {
    if (!bridge || (patch && r.current.saving)) return;
    const ver = ++r.current.ver;
    const key = patch ? "saving" : "loading";
    if (patch) r.current.saving = true;
    setSt((s) => ({ ...s, [key]: true, error: null }));
    try {
      const next = normalizeDesktopPreferences(await work());
      if (!r.current.mounted || r.current.ver !== ver) return;
      r.current.failed = null;
      setSt((s) => ({ ...s, preferences: next }));
      if (patch) localSubs.get(bridge)?.forEach((fn) => fn(next));
    } catch (c) {
      if (!r.current.mounted || r.current.ver !== ver) return;
      if (patch) r.current.failed = patch;
      setSt((s) => ({ ...s, error: c instanceof Error && c.message ? c.message : fallback }));
    } finally {
      if (r.current.ver === ver) {
        if (patch) r.current.saving = false;
        if (r.current.mounted) setSt((s) => ({ ...s, [key]: false }));
      }
    }
  }, [bridge]);

  const load = useCallback(() => run(() => bridge!.get(), errMsg("读取桌面客户端", "read desktop app settings")), [bridge, run]);
  const patch = useCallback((p: DesktopPreferencesPatch, fb: string) => run(() => bridge!.set(p), fb, p), [bridge, run]);

  useEffect(() => {
    r.current.mounted = true;
    if (!bridge) {
      setSt({ loading: false, saving: false, preferences: null, error: null });
      return () => { r.current.mounted = false; };
    }
    void load();
    const apply = (next: unknown) => {
      if (!r.current.mounted) return;
      try {
        r.current.failed = null;
        setSt((s) => ({ ...s, preferences: normalizeDesktopPreferences(next), error: null }));
      } catch {}
    };
    const offExt = bridge.onChange?.(apply);
    const bucket = localSubs.get(bridge) ?? new Set();
    localSubs.set(bridge, bucket.add(apply));
    return () => {
      r.current.mounted = false;
      offExt?.();
      bucket.delete(apply);
      if (!bucket.size) localSubs.delete(bridge);
    };
  }, [bridge, load]);

  const setBackgroundRunning = useCallback((backgroundRunning: boolean) => patch({ backgroundRunning }, errMsg("保存后台运行", "save background running")), [patch]);
  const setAutoUpdate = useCallback((autoUpdate: boolean) => patch({ autoUpdate }, errMsg("保存自动更新", "save automatic updates")), [patch]);
  const setNotifications = useCallback((notifications: Partial<DesktopNotificationPreferences>) => patch({ notifications }, errMsg("保存通知", "save notification settings")), [patch]);
  const retry = useCallback(() => (
    st.preferences !== null && r.current.failed !== null ? patch(r.current.failed, errMsg("保存桌面客户端", "save desktop app settings")) : load()
  ), [st.preferences, load, patch]);

  return { supported: Boolean(bridge), ...st, setBackgroundRunning, setAutoUpdate, setNotifications, retry };
}
