import type { MenuItemConstructorOptions } from "electron";
import { desktopShellText, desktopTrayUnreadTooltip } from "./desktop-menu.js";
import type { DesktopLocale } from "./desktop-preferences.js";
import { formatDockBadgeText, normalizeDesktopBadgeCount } from "./notifications.js";

export interface ManagedTray {
  setToolTip(toolTip: string): void; setContextMenu(menu: unknown): void; setImage?(image: unknown): void;
  on(event: "click", listener: () => void): void; destroy(): void; isDestroyed(): boolean;
}
export const createDesktopTrayMenuTemplate = (o: {
  appName: string; locale?: DesktopLocale; onFocusWindow(): void; onNewTopic(): void; onOpenSettings(): void; onQuit(): void;
}): MenuItemConstructorOptions[] => [
  { label: desktopShellText("show", o.locale, o.appName), click: o.onFocusWindow },
  { label: desktopShellText("newTopic", o.locale), click: o.onNewTopic },
  { label: desktopShellText("settings", o.locale), click: o.onOpenSettings },
  { type: "separator" },
  { label: desktopShellText("quit", o.locale, o.appName), click: o.onQuit },
];
export function loadDesktopTrayIcon<T extends { isEmpty(): boolean; setTemplateImage(option: boolean): void }>(
  iconPath: string, createFromPath: (file: string) => T, platform: NodeJS.Platform, opts: { template?: boolean } = {},
): T {
  const img = createFromPath(iconPath);
  if (img.isEmpty()) throw new Error(`无法加载任务栏常驻图标：${iconPath}`);
  if (platform === "darwin") img.setTemplateImage(opts.template !== false);
  return img;
}
export function createDesktopTrayController(opts: {
  appName: string; platform: NodeJS.Platform; getLocale?(): DesktopLocale | undefined;
  createTray(): ManagedTray; resolveIcon?(badgeActive: boolean): unknown; buildMenu(tpl: MenuItemConstructorOptions[]): unknown;
  onFocusWindow(): void; onNewTopic(): void; onOpenSettings(): void; onQuit(): void; onLog?(msg: string): void;
}) {
  let tray: ManagedTray | undefined, disposed = false, badge = 0;
  const live = () => (tray && !tray.isDestroyed() ? tray : undefined);
  const destroy = () => { const t = tray; tray = undefined; if (t && !t.isDestroyed()) t.destroy(); };
  const logErr = (p: string, e: unknown) => opts.onLog?.(`${p}：${e instanceof Error ? e.message : "未知错误"}`);
  const applyMenu = (t: ManagedTray) => t.setContextMenu(opts.buildMenu(createDesktopTrayMenuTemplate({ ...opts, locale: opts.getLocale?.() })));
  const applyVisual = (t: ManagedTray) => {
    const label = formatDockBadgeText(badge);
    t.setToolTip(label ? desktopTrayUnreadTooltip(opts.appName, label, opts.getLocale?.()) : opts.appName);
    if (!opts.resolveIcon || !t.setImage) return;
    try { t.setImage(opts.resolveIcon(badge > 0)); } catch (e) { logErr("更新任务栏图标失败", e); }
  };
  return {
    sync(enabled: boolean) {
      if (disposed) return;
      if (!enabled) return destroy();
      const cur = live();
      if (cur) { applyMenu(cur); applyVisual(cur); return; }
      try {
        const created = opts.createTray();
        applyVisual(created); applyMenu(created);
        if (opts.platform !== "darwin") created.on("click", opts.onFocusWindow);
        tray = created;
      } catch (e) { logErr("创建任务栏常驻图标失败", e); }
    },
    setBadge(value: number | boolean) {
      const next = disposed ? badge : (normalizeDesktopBadgeCount(value) ?? 0);
      if (next === badge) return;
      badge = next; const cur = live(); if (cur) applyVisual(cur);
    },
    refreshTheme() { const cur = live(); if (!disposed && cur && !(opts.platform === "darwin" && badge <= 0)) applyVisual(cur); },
    isActive: () => Boolean(live()),
    dispose() { disposed = true; badge = 0; destroy(); },
  };
}
