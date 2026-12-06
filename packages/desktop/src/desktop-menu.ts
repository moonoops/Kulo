import type { MenuItemConstructorOptions } from "electron";
import type { DesktopLocale } from "./desktop-preferences.js";

export const DESKTOP_APP_COMMANDS = [
  "new-topic", "open-settings", "search-conversations", "find-in-conversation",
  "toggle-left-panel", "toggle-right-panel", "open-main-chat",
  "stop-generation", "copy-last-reply", "save-active",
] as const;

export type DesktopAppCommand = (typeof DESKTOP_APP_COMMANDS)[number];
const COMMAND_SET = new Set<string>(DESKTOP_APP_COMMANDS);
const REVEAL_SET = new Set<DesktopAppCommand>([
  "new-topic", "open-settings", "search-conversations", "find-in-conversation", "open-main-chat",
]);

export const isDesktopAppCommand = (v: unknown): v is DesktopAppCommand =>
  typeof v === "string" && COMMAND_SET.has(v);
export const shouldRevealWindowForCommand = (cmd: DesktopAppCommand): boolean => REVEAL_SET.has(cmd);

const SHELL_TEXT = {
  about: ["关于", "About"], settings: ["设置…", "Settings…"], show: ["显示", "Show"],
  openDataDir: ["打开数据目录", "Open Data Directory"], openLog: ["打开日志", "Open Log"],
  hide: ["隐藏", "Hide"], hideOthers: ["隐藏其他应用", "Hide Others"], unhide: ["显示全部", "Show All"],
  quit: ["退出", "Quit"], file: ["文件", "File"], newTopic: ["新建话题", "New Topic"],
  saveActive: ["保存更改", "Save Changes"], closeWindow: ["关闭窗口", "Close Window"],
  edit: ["编辑", "Edit"], undo: ["撤销", "Undo"], redo: ["重做", "Redo"],
  cut: ["剪切", "Cut"], copy: ["复制", "Copy"], paste: ["粘贴", "Paste"],
  pasteMatch: ["粘贴并匹配样式", "Paste and Match Style"], delete: ["删除", "Delete"],
  selectAll: ["全选", "Select All"], findInConv: ["在当前对话中查找", "Find in Conversation"],
  searchAll: ["搜索全部对话", "Search All Conversations"], view: ["显示", "View"],
  toggleLeft: ["切换左侧导航栏", "Toggle Left Sidebar"], toggleRight: ["切换右侧面板", "Toggle Right Panel"],
  resetZoom: ["实际大小", "Actual Size"], zoomIn: ["放大", "Zoom In"], zoomOut: ["缩小", "Zoom Out"],
  fullscreen: ["切换全屏", "Toggle Full Screen"], reload: ["重新加载", "Reload"],
  devTools: ["开发者工具", "Developer Tools"], conversation: ["对话", "Conversation"],
  mainChat: ["回到主对话", "Back to Main Chat"], stopGen: ["停止生成", "Stop Generation"],
  copyLast: ["复制最新回复", "Copy Last Reply"], develop: ["开发", "Develop"],
  restartServices: ["重启后台服务", "Restart Background Services"],
  useInstalled: ["使用已安装版本", "Use Installed Version"], window: ["窗口", "Window"],
  minimize: ["最小化", "Minimize"], zoom: ["缩放", "Zoom"], front: ["前置全部窗口", "Bring All to Front"],
  help: ["帮助", "Help"], copyRepair: ["复制修复信息", "Copy Repair Info"], copyLink: ["复制链接", "Copy Link"],
  cancel: ["取消", "Cancel"],
  reloadWarnTitle: ["重新加载将丢失未保存的修改", "Reloading will discard unsaved changes"],
  reloadWarnDetail: ["当前设置存在尚未保存的草稿。是否放弃修改并重新加载界面？", "You have unsaved draft settings. Discard changes and reload?"],
  discardQuit: ["放弃并退出", "Discard & Quit"],
  quitWarnTitle: ["关闭窗口将丢失未保存的修改", "Closing will discard unsaved changes"],
  quitWarnDetail: ["当前设置存在尚未保存的草稿。是否放弃修改并退出 Kulo？", "You have unsaved draft settings. Discard changes and quit Kulo?"],
} as const;

export type DesktopShellTextKey = keyof typeof SHELL_TEXT;
export const desktopShellText = (key: DesktopShellTextKey, locale?: DesktopLocale, appName?: string): string => {
  const label = SHELL_TEXT[key][locale === "en" ? 1 : 0];
  return appName ? `${label} ${appName}` : label;
};
export const desktopTrayUnreadTooltip = (appName: string, badge: string, locale?: DesktopLocale): string =>
  locale === "en" ? `${appName} · ${badge} unread` : `${appName} · ${badge} 条未读`;

export interface DesktopReloadTarget { webContents?: { reload(): void } }
export interface DesktopMenuOptions {
  appName: string; platform: NodeJS.Platform; showUseInstalled: boolean; locale?: DesktopLocale;
  onFocusWindow(): void; onOpenDataDir(): void; onOpenLog(): void; onRestartServices(): void;
  onUseInstalled(): void; onCopyRepair(): void; onReload(w?: DesktopReloadTarget): void; onCommand(c: DesktopAppCommand): void;
}

const SEP: MenuItemConstructorOptions = { type: "separator" };

export function createDesktopMenuTemplate(o: DesktopMenuOptions): MenuItemConstructorOptions[] {
  const isMac = o.platform === "darwin";
  const t = (k: DesktopShellTextKey, withApp = false) => desktopShellText(k, o.locale, withApp ? o.appName : undefined);
  const cmd = (k: DesktopShellTextKey, accelerator: string, c: DesktopAppCommand): MenuItemConstructorOptions =>
    ({ label: t(k), accelerator, click: () => o.onCommand(c) });
  const role = (r: MenuItemConstructorOptions["role"], k: DesktopShellTextKey, withApp = false, accelerator?: string): MenuItemConstructorOptions =>
    ({ role: r, label: t(k, withApp), ...(accelerator ? { accelerator } : {}) });
  const act = (k: DesktopShellTextKey, click: () => void, withApp = false): MenuItemConstructorOptions =>
    ({ label: t(k, withApp), click });
  const common = [cmd("settings", "CmdOrCtrl+,", "open-settings"), act("openDataDir", o.onOpenDataDir), act("openLog", o.onOpenLog)];
  return [
    ...(isMac ? [{
      label: o.appName,
      submenu: [
        role("about", "about", true), SEP, common[0]!, SEP, act("show", o.onFocusWindow, true), common[1]!, common[2]!,
        SEP, role("hide", "hide", true), role("hideOthers", "hideOthers"), role("unhide", "unhide"), SEP, role("quit", "quit", true),
      ],
    }] : []),
    { label: t("file"), submenu: [
      cmd("newTopic", "CmdOrCtrl+N", "new-topic"), cmd("saveActive", "CmdOrCtrl+S", "save-active"),
      ...(!isMac ? [SEP, ...common] : []), SEP, role("close", "closeWindow"), ...(!isMac ? [role("quit", "quit", true)] : []),
    ] },
    { label: t("edit"), submenu: [
      role("undo", "undo"), role("redo", "redo"), SEP, role("cut", "cut"), role("copy", "copy"), role("paste", "paste"),
      role("pasteAndMatchStyle", "pasteMatch"), role("delete", "delete"), role("selectAll", "selectAll"), SEP,
      cmd("findInConv", "CmdOrCtrl+F", "find-in-conversation"), cmd("searchAll", "CmdOrCtrl+K", "search-conversations"),
    ] },
    { label: t("view"), submenu: [
      cmd("toggleLeft", "CmdOrCtrl+\\", "toggle-left-panel"), cmd("toggleRight", "CmdOrCtrl+Shift+\\", "toggle-right-panel"), SEP,
      role("resetZoom", "resetZoom"), role("zoomIn", "zoomIn", false, "CmdOrCtrl+="), role("zoomOut", "zoomOut"), SEP,
      role("togglefullscreen", "fullscreen"), SEP,
      { label: t("reload"), accelerator: "CmdOrCtrl+R", click: (_i, w) => o.onReload(w as DesktopReloadTarget | undefined) },
      role("toggleDevTools", "devTools"),
    ] },
    { label: t("conversation"), submenu: [
      cmd("mainChat", "CmdOrCtrl+1", "open-main-chat"), cmd("stopGen", "CmdOrCtrl+.", "stop-generation"),
      cmd("copyLast", "CmdOrCtrl+Shift+C", "copy-last-reply"),
    ] },
    { label: t("develop"), submenu: [
      act("restartServices", o.onRestartServices),
      ...(o.showUseInstalled ? [act("useInstalled", o.onUseInstalled)] : []),
    ] },
    { role: "windowMenu", label: t("window"), submenu: [role("minimize", "minimize"), role("zoom", "zoom"), SEP, role("front", "front")] },
    { role: "help", label: t("help"), submenu: [act("copyRepair", o.onCopyRepair)] },
  ];
}

export interface DesktopContextMenuEditFlags {
  canUndo?: boolean; canRedo?: boolean; canCut?: boolean; canCopy?: boolean;
  canPaste?: boolean; canDelete?: boolean; canSelectAll?: boolean; canEditRichly?: boolean;
}
export interface DesktopContextMenuParams {
  isEditable: boolean; selectionText: string; editFlags?: DesktopContextMenuEditFlags;
  misspelledWord?: string; dictionarySuggestions?: readonly string[];
}
export interface DesktopContextMenuOptions {
  locale?: DesktopLocale; hasClipboardContent?: boolean; copyLinkUrl?: string;
  onPaste?: () => void; onReplaceMisspelling?: (s: string) => void; onCopyLink?: (url: string) => void;
}

export function createDesktopContextMenuTemplate(
  params: DesktopContextMenuParams, options: DesktopContextMenuOptions = {},
): MenuItemConstructorOptions[] {
  const f = params.editFlags ?? {};
  const t = (k: DesktopShellTextKey) => desktopShellText(k, options.locale);
  const editRole = (role: MenuItemConstructorOptions["role"], k: DesktopShellTextKey, enabled?: boolean): MenuItemConstructorOptions =>
    ({ role, label: t(k), enabled: Boolean(enabled) });
  if (params.isEditable) {
    const items: MenuItemConstructorOptions[] = [];
    if (params.misspelledWord && params.dictionarySuggestions?.length && options.onReplaceMisspelling) {
      for (const s of params.dictionarySuggestions.slice(0, 5)) items.push({ label: s, click: () => options.onReplaceMisspelling!(s) });
      items.push(SEP);
    }
    const paste: MenuItemConstructorOptions = f.canPaste
      ? { role: "paste", label: t("paste"), enabled: true }
      : options.hasClipboardContent && options.onPaste
        ? { label: t("paste"), enabled: true, click: options.onPaste }
        : { role: "paste", label: t("paste"), enabled: false };
    items.push(
      editRole("undo", "undo", f.canUndo), editRole("redo", "redo", f.canRedo), SEP,
      editRole("cut", "cut", f.canCut), editRole("copy", "copy", f.canCopy), paste,
      ...(f.canEditRichly ? [editRole("pasteAndMatchStyle", "pasteMatch", f.canPaste)] : []),
      editRole("delete", "delete", f.canDelete), SEP, editRole("selectAll", "selectAll", f.canSelectAll),
    );
    return items;
  }
  const items: MenuItemConstructorOptions[] = [];
  if (params.selectionText.trim()) items.push({ role: "copy", label: t("copy"), enabled: f.canCopy !== false });
  if (options.copyLinkUrl && options.onCopyLink) items.push({ label: t("copyLink"), click: () => options.onCopyLink!(options.copyLinkUrl!) });
  return items;
}

export interface ManagedDesktopWindow {
  isDestroyed(): boolean; isFullScreen(): boolean; setFullScreen(flag: boolean): void; hide(): void; webContents: { reload(): void };
}
export interface MainWindowCloseController {
  handleClose(e: { preventDefault(): void }, win: ManagedDesktopWindow, isQuitting: boolean, keepBg?: boolean): void;
  handleLeaveFullScreen(win: ManagedDesktopWindow, isQuitting: boolean): void;
  handleFocusOrActivate(): void;
  requestReload(win: ManagedDesktopWindow): void;
  clearPendingReload(): void;
  handleWillPreventUnload(e: { preventDefault(): void }, isQuitting: boolean, confirmReload: () => boolean, keepBg?: boolean, confirmClose?: () => boolean): void;
}

export function createMainWindowCloseController(reloadWindowMs = 2_000): MainWindowCloseController {
  let hideAfterFullScreen = false, pendingReload = false;
  let reloadTimer: ReturnType<typeof setTimeout> | undefined;
  const clearPendingReload = () => {
    pendingReload = false;
    if (reloadTimer) { clearTimeout(reloadTimer); reloadTimer = undefined; }
  };
  return {
    handleClose(e, win, isQuitting, keepBg = true) {
      if (isQuitting) return;
      if (!keepBg) { hideAfterFullScreen = false; return; }
      e.preventDefault();
      if (win.isDestroyed()) return;
      if (win.isFullScreen()) { hideAfterFullScreen = true; win.setFullScreen(false); }
      else { hideAfterFullScreen = false; win.hide(); }
    },
    handleLeaveFullScreen(win, isQuitting) {
      if (!hideAfterFullScreen) return;
      hideAfterFullScreen = false;
      if (!isQuitting && !win.isDestroyed()) win.hide();
    },
    handleFocusOrActivate() { hideAfterFullScreen = false; },
    requestReload(win) {
      if (win.isDestroyed()) return;
      clearPendingReload(); pendingReload = true;
      reloadTimer = setTimeout(clearPendingReload, reloadWindowMs); reloadTimer.unref?.();
      win.webContents.reload();
    },
    clearPendingReload,
    handleWillPreventUnload(e, isQuitting, confirmReload, keepBg = true, confirmClose = confirmReload) {
      if (isQuitting) { clearPendingReload(); e.preventDefault(); return; }
      if (pendingReload) { clearPendingReload(); if (confirmReload()) e.preventDefault(); return; }
      if (!keepBg) { if (confirmClose()) e.preventDefault(); return; }
      e.preventDefault();
    },
  };
}
