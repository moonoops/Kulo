import { join } from "node:path";
import { isPlainObject, readSecureJsonFile, registerTrustedIpc, writeSecureFileSync, type TrustedIpcBase } from "./desktop-fs.js";

export type DesktopLocale = "zh-CN" | "en";
export interface DesktopNotificationPreferences { enabled: boolean; sound: boolean; badge: boolean }
export interface DesktopPreferences { backgroundRunning: boolean; autoUpdate: boolean; notifications: DesktopNotificationPreferences; locale?: DesktopLocale }
export interface DesktopPreferencesPatch { backgroundRunning?: boolean; autoUpdate?: boolean; notifications?: Partial<DesktopNotificationPreferences>; locale?: DesktopLocale }

export const DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES: Readonly<DesktopNotificationPreferences> = Object.freeze({ enabled: true, sound: false, badge: true });
export const DEFAULT_DESKTOP_PREFERENCES: Readonly<DesktopPreferences> = Object.freeze({
  backgroundRunning: true, autoUpdate: true, notifications: DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES,
});
export const DESKTOP_PREFERENCES_FILENAME = "desktop-preferences.json";
export const DESKTOP_PREFERENCES_CHANNELS = {
  get: "kulo:desktop-preferences-get", set: "kulo:desktop-preferences-set", changed: "kulo:desktop-preferences-changed",
} as const;

const NOTIF_KEYS = new Set(["enabled", "sound", "badge"]);
const PATCH_KEYS = new Set(["backgroundRunning", "autoUpdate", "notifications", "locale"]);
const STORED_KEYS = new Set(["formatVersion", "backgroundRunning", "autoUpdate", "notifications", "locale"]);

export const isDesktopLocale = (v: unknown): v is DesktopLocale => v === "zh-CN" || v === "en";
const clone = (v: DesktopPreferences): DesktopPreferences => ({
  backgroundRunning: v.backgroundRunning, autoUpdate: v.autoUpdate, notifications: { ...v.notifications }, ...(v.locale ? { locale: v.locale } : {}),
});

function parseNotif(raw: unknown, allowEmpty: boolean, invalidMsg: string, typeMsg: string): Partial<DesktopNotificationPreferences> {
  if (!isPlainObject(raw)) throw new Error(invalidMsg);
  const entries = Object.entries(raw);
  if (!allowEmpty && !entries.length) throw new Error(invalidMsg);
  const out: Partial<DesktopNotificationPreferences> = {};
  for (const [k, v] of entries) {
    if (!NOTIF_KEYS.has(k)) throw new Error(invalidMsg);
    if (v === undefined && allowEmpty) continue;
    if (typeof v !== "boolean") throw new Error(typeMsg);
    out[k as keyof DesktopNotificationPreferences] = v;
  }
  return out;
}

export function parseDesktopPreferencesPatch(raw: unknown): DesktopPreferencesPatch {
  if (!isPlainObject(raw) || !Object.keys(raw).length) throw new Error("桌面偏好参数无效。");
  const patch: DesktopPreferencesPatch = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!PATCH_KEYS.has(k)) throw new Error("桌面偏好参数无效。");
    if (k === "backgroundRunning") { if (typeof v !== "boolean") throw new Error("后台运行配置必须是布尔值。"); patch.backgroundRunning = v; }
    else if (k === "autoUpdate") { if (typeof v !== "boolean") throw new Error("自动更新配置必须是布尔值。"); patch.autoUpdate = v; }
    else if (k === "notifications") patch.notifications = parseNotif(v, false, "通知偏好参数无效。", "通知偏好配置必须是布尔值。");
    else if (!isDesktopLocale(v)) throw new Error("桌面语言偏好无效。");
    else patch.locale = v;
  }
  return patch;
}

export function readDesktopPreferencesFile(file: string): DesktopPreferences {
  return readSecureJsonFile(file, 16 * 1024, "桌面偏好文件无效。", (raw) => {
    if (!isPlainObject(raw) || Object.keys(raw).some((k) => !STORED_KEYS.has(k))) throw new Error("桌面偏好格式无效。");
    if (raw.formatVersion !== undefined && raw.formatVersion !== 1) throw new Error("桌面偏好版本无效。");
    if (typeof raw.backgroundRunning !== "boolean" || (raw.autoUpdate !== undefined && typeof raw.autoUpdate !== "boolean") || (raw.locale !== undefined && !isDesktopLocale(raw.locale))) throw new Error("桌面偏好内容无效。");
    const notif = raw.notifications === undefined ? {} : parseNotif(raw.notifications, true, "桌面偏好格式无效。", "桌面偏好内容无效。");
    return {
      backgroundRunning: raw.backgroundRunning,
      autoUpdate: raw.autoUpdate ?? true,
      notifications: { ...DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES, ...notif },
      ...(raw.locale ? { locale: raw.locale } : {}),
    };
  }) ?? clone(DEFAULT_DESKTOP_PREFERENCES);
}

export function writeDesktopPreferencesFile(file: string, preferences: DesktopPreferences) {
  writeSecureFileSync(file, `${JSON.stringify({ formatVersion: 1, ...clone(preferences) }, null, 2)}\n`, {
    prefix: "desktop-preferences", invalidTarget: "桌面偏好保存位置不可用。", writeError: "无法保存桌面偏好设置，请检查数据目录权限。",
  });
}

export function createDesktopPreferencesStore(opts: { dataDir: string; onChange?(next: DesktopPreferences): void; onLog?(msg: string): void }) {
  const file = join(opts.dataDir, DESKTOP_PREFERENCES_FILENAME);
  let cur: DesktopPreferences;
  try { cur = readDesktopPreferencesFile(file); }
  catch (e) { opts.onLog?.(`读取桌面偏好失败，已恢复默认值：${e instanceof Error ? e.message : "未知错误"}`); cur = clone(DEFAULT_DESKTOP_PREFERENCES); }
  return {
    get: () => clone(cur),
    update(raw: unknown) {
      const p = parseDesktopPreferencesPatch(raw), locale = p.locale ?? cur.locale;
      const next: DesktopPreferences = {
        backgroundRunning: p.backgroundRunning ?? cur.backgroundRunning,
        autoUpdate: p.autoUpdate ?? cur.autoUpdate,
        notifications: { ...cur.notifications, ...(p.notifications ?? {}) }, ...(locale ? { locale } : {}),
      };
      writeDesktopPreferencesFile(file, next);
      cur = next; opts.onChange?.(clone(cur));
      return clone(cur);
    },
  };
}

export function configureDesktopPreferenceHandlers(opts: TrustedIpcBase & { preferences: ReturnType<typeof createDesktopPreferencesStore> }) {
  registerTrustedIpc({
    ...opts, denied: "无法从此页面修改桌面偏好。", invalidArgs: "桌面偏好参数无效。",
    routes: [
      { channel: DESKTOP_PREFERENCES_CHANNELS.get, min: 0, max: 0, fn: () => opts.preferences.get() },
      { channel: DESKTOP_PREFERENCES_CHANNELS.set, min: 1, max: 1, fn: (_e, p) => opts.preferences.update(p) },
    ],
  });
}
