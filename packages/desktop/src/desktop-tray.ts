import type { MenuItemConstructorOptions } from "electron";
import { desktopShellText, desktopTrayUnreadTooltip } from "./desktop-menu.js";
import type { DesktopLocale } from "./desktop-preferences.js";
import { formatDockBadgeText, normalizeDesktopBadgeCount } from "./notifications.js";

export interface DesktopTrayMenuOptions {
  appName: string; locale?: DesktopLocale;
  onFocusWindow(): void; onNewTopic(): void; onOpenSettings(): void; onQuit(): void;
}

export function createDesktopTrayMenuTemplate(o: DesktopTrayMenuOptions): MenuItemConstructorOptions[] {
  return [
    { label: desktopShellText("show", o.locale, o.appName), click: o.onFocusWindow },
    { label: desktopShellText("newTopic", o.locale), click: o.onNewTopic },
    { label: desktopShellText("settings", o.locale), click: o.onOpenSettings },
    { type: "separator" },
    { label: desktopShellText("quit", o.locale, o.appName), click: o.onQuit },
  ];
}

export interface ManagedTray {
  setToolTip(toolTip: string): void; setContextMenu(menu: unknown): void; setImage?(image: unknown): void;
  on(event: "click", listener: () => void): void; destroy(): void; isDestroyed(): boolean;
}
export interface TrayNativeImageLike { isEmpty(): boolean; setTemplateImage(option: boolean): void }

export function loadDesktopTrayIcon<T extends TrayNativeImageLike>(
  iconPath: string, createFromPath: (file: string) => T, platform: NodeJS.Platform, opts: { template?: boolean } = {},
): T {
  const image = createFromPath(iconPath);
  if (image.isEmpty()) throw new Error(`无法加载任务栏常驻图标：${iconPath}`);
  if (platform === "darwin") image.setTemplateImage(opts.template !== false);
  return image;
}

export interface DesktopTrayController {
  sync(enabled: boolean): void; setBadge(count: number | boolean): void;
  refreshTheme(): void; isActive(): boolean; dispose(): void;
}

export function createDesktopTrayController(opts: {
  appName: string; platform: NodeJS.Platform; getLocale?(): DesktopLocale | undefined;
  createTray(): ManagedTray; resolveIcon?(badgeActive: boolean): unknown;
  buildMenu(template: MenuItemConstructorOptions[]): unknown;
  onFocusWindow(): void; onNewTopic(): void; onOpenSettings(): void; onQuit(): void; onLog?(msg: string): void;
}): DesktopTrayController {
  let tray: ManagedTray | undefined, disposed = false, badgeCount = 0;
  const activeTray = () => (tray && !tray.isDestroyed() ? tray : undefined);
  const destroyTray = () => { const cur = tray; tray = undefined; if (cur && !cur.isDestroyed()) cur.destroy(); };
  const applyMenu = (t: ManagedTray) =>
    t.setContextMenu(opts.buildMenu(createDesktopTrayMenuTemplate({ ...opts, locale: opts.getLocale?.() })));
  const applyVisual = (t: ManagedTray) => {
    const label = formatDockBadgeText(badgeCount);
    t.setToolTip(label ? desktopTrayUnreadTooltip(opts.appName, label, opts.getLocale?.()) : opts.appName);
    if (!opts.resolveIcon || !t.setImage) return;
    try { t.setImage(opts.resolveIcon(badgeCount > 0)); }
    catch (e) { opts.onLog?.(`更新任务栏图标失败：${e instanceof Error ? e.message : "未知错误"}`); }
  };

  return {
    sync(enabled) {
      if (disposed) return;
      if (!enabled) { destroyTray(); return; }
      const cur = activeTray();
      if (cur) { applyMenu(cur); applyVisual(cur); return; }
      try {
        const created = opts.createTray();
        applyVisual(created); applyMenu(created);
        if (opts.platform !== "darwin") created.on("click", opts.onFocusWindow);
        tray = created;
      } catch (e) { opts.onLog?.(`创建任务栏常驻图标失败：${e instanceof Error ? e.message : "未知错误"}`); }
    },
    setBadge(value) {
      if (disposed) return;
      const next = normalizeDesktopBadgeCount(value) ?? 0;
      if (next === badgeCount) return;
      badgeCount = next;
      const cur = activeTray();
      if (cur) applyVisual(cur);
    },
    refreshTheme() {
      const cur = activeTray();
      if (!disposed && cur && !(opts.platform === "darwin" && badgeCount <= 0)) applyVisual(cur);
    },
    isActive: () => Boolean(activeTray()),
    dispose() { disposed = true; badgeCount = 0; destroyTray(); },
  };
}
