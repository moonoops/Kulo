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
export const isDesktopAppCommand = (v: unknown): v is DesktopAppCommand => typeof v === "string" && COMMAND_SET.has(v);
export const shouldRevealWindowForCommand = (cmd: DesktopAppCommand): boolean => REVEAL_SET.has(cmd);

const SHELL_TEXT = {
  about: ["关于", "About"], settings: ["设置…", "Settings…"], show: ["显示", "Show"],
  openDataDir: ["打开数据目录", "Open Data Directory"], openLog: ["打开日志", "Open Log"],
  hide: ["隐藏", "Hide"], hideOthers: ["隐藏其他应用", "Hide Others"], unhide: ["显示全部", "Show All"],
  quit: ["退出", "Quit"], file: ["文件", "File"], newTopic: ["新建话题", "New Topic"],
  saveActive: ["保存更改", "Save Changes"], close: ["关闭窗口", "Close Window"],
  edit: ["编辑", "Edit"], undo: ["撤销", "Undo"], redo: ["重做", "Redo"],
  cut: ["剪切", "Cut"], copy: ["复制", "Copy"], paste: ["粘贴", "Paste"],
  pasteAndMatchStyle: ["粘贴并匹配样式", "Paste and Match Style"], delete: ["删除", "Delete"],
  selectAll: ["全选", "Select All"], findInConv: ["在当前对话中查找", "Find in Conversation"],
  searchAll: ["搜索全部对话", "Search All Conversations"], view: ["显示", "View"],
  toggleLeft: ["切换左侧导航栏", "Toggle Left Sidebar"], toggleRight: ["切换右侧面板", "Toggle Right Panel"],
  resetZoom: ["实际大小", "Actual Size"], zoomIn: ["放大", "Zoom In"], zoomOut: ["缩小", "Zoom Out"],
  togglefullscreen: ["切换全屏", "Toggle Full Screen"], reload: ["重新加载", "Reload"],
  toggleDevTools: ["开发者工具", "Developer Tools"], conversation: ["对话", "Conversation"],
  mainChat: ["回到主对话", "Back to Main Chat"], stopGen: ["停止生成", "Stop Generation"],
  copyLast: ["复制最新回复", "Copy Last Reply"], develop: ["开发", "Develop"],
  restartServices: ["重启后台服务", "Restart Background Services"],
  useInstalled: ["使用已安装版本", "Use Installed Version"], window: ["窗口", "Window"],
  minimize: ["最小化", "Minimize"], zoom: ["缩放", "Zoom"], front: ["前置全部窗口", "Bring All to Front"],
  help: ["帮助", "Help"], copyRepair: ["复制修复信息", "Copy Repair Info"], copyLink: ["复制链接", "Copy Link"],
  checkForUpdates: ["检查更新…", "Check for Updates…"],
  cancel: ["取消", "Cancel"],
  reloadWarnTitle: ["重新加载将丢失未保存的修改", "Reloading will discard unsaved changes"],
  reloadWarnDetail: ["当前设置存在尚未保存的草稿。是否放弃修改并重新加载界面？", "You have unsaved draft settings. Discard changes and reload?"],
  discardQuit: ["放弃并退出", "Discard & Quit"],
  quitWarnTitle: ["关闭窗口将丢失未保存的修改", "Closing will discard unsaved changes"],
  quitWarnDetail: ["当前设置存在尚未保存的草稿。是否放弃修改并退出 Kulo？", "You have unsaved draft settings. Discard changes and quit Kulo?"],
} as const;

export type DesktopShellTextKey = keyof typeof SHELL_TEXT;
type Key = DesktopShellTextKey;
type Item = MenuItemConstructorOptions;
type RoleKey = Item["role"] & Key;
type ReloadTarget = { webContents?: { reload(): void } };

export const desktopShellText = (key: Key, locale?: DesktopLocale, appName?: string) =>
  `${SHELL_TEXT[key][locale === "en" ? 1 : 0]}${appName ? ` ${appName}` : ""}`;
export const desktopTrayUnreadTooltip = (appName: string, badge: string, locale?: DesktopLocale) =>
  locale === "en" ? `${appName} · ${badge} unread` : `${appName} · ${badge} 条未读`;

const SEP: Item = { type: "separator" };

export function createDesktopMenuTemplate(o: {
  appName: string; platform: NodeJS.Platform; showUseInstalled: boolean; locale?: DesktopLocale;
  onFocusWindow(): void; onOpenDataDir(): void; onOpenLog(): void; onRestartServices(): void;
  onUseInstalled(): void; onCopyRepair(): void; onCheckForUpdates?(): void; onReload(w?: ReloadTarget): void; onCommand(c: DesktopAppCommand): void;
}): Item[] {
  const isMac = o.platform === "darwin";
  const t = (k: Key, app = false) => desktopShellText(k, o.locale, app ? o.appName : undefined);
  const cmd = (k: Key, key: string, c: DesktopAppCommand): Item => ({ label: t(k), accelerator: `CmdOrCtrl+${key}`, click: () => o.onCommand(c) });
  const role = (r: RoleKey, app = false, key?: string): Item => ({ role: r, label: t(r, app), ...(key ? { accelerator: `CmdOrCtrl+${key}` } : {}) });
  const roles = (...xs: Array<RoleKey | "-">): Item[] => xs.map((x) => (x === "-" ? SEP : role(x)));
  const act = (k: Key, click: () => void, app = false): Item => ({ label: t(k, app), click });
  const common = [cmd("settings", ",", "open-settings"), act("openDataDir", o.onOpenDataDir), act("openLog", o.onOpenLog)];
  const updateItem = o.onCheckForUpdates ? [act("checkForUpdates", o.onCheckForUpdates)] : [];
  return [
    ...(isMac ? [{
      label: o.appName,
      submenu: [
        role("about", true), ...updateItem, SEP, common[0]!, SEP, act("show", o.onFocusWindow, true), common[1]!, common[2]!,
        SEP, role("hide", true), ...roles("hideOthers", "unhide", "-"), role("quit", true),
      ],
    }] : []),
    { label: t("file"), submenu: [
      cmd("newTopic", "N", "new-topic"), cmd("saveActive", "S", "save-active"),
      ...(!isMac ? [SEP, ...common] : []), SEP, role("close"), ...(!isMac ? [role("quit", true)] : []),
    ] },
    { label: t("edit"), submenu: [
      ...roles("undo", "redo", "-", "cut", "copy", "paste", "pasteAndMatchStyle", "delete", "selectAll", "-"),
      cmd("findInConv", "F", "find-in-conversation"), cmd("searchAll", "K", "search-conversations"),
    ] },
    { label: t("view"), submenu: [
      cmd("toggleLeft", "\\", "toggle-left-panel"), cmd("toggleRight", "Shift+\\", "toggle-right-panel"), SEP,
      role("resetZoom"), role("zoomIn", false, "="), ...roles("zoomOut", "-", "togglefullscreen", "-"),
      { label: t("reload"), accelerator: "CmdOrCtrl+R", click: (_i, w) => o.onReload(w as ReloadTarget | undefined) },
      role("toggleDevTools"),
    ] },
    { label: t("conversation"), submenu: [
      cmd("mainChat", "1", "open-main-chat"), cmd("stopGen", ".", "stop-generation"), cmd("copyLast", "Shift+C", "copy-last-reply"),
    ] },
    { label: t("develop"), submenu: [
      act("restartServices", o.onRestartServices),
      ...(o.showUseInstalled ? [act("useInstalled", o.onUseInstalled)] : []),
    ] },
    { role: "windowMenu", label: t("window"), submenu: roles("minimize", "zoom", "-", "front") },
    { role: "help", label: t("help"), submenu: [...(!isMac ? updateItem : []), act("copyRepair", o.onCopyRepair)] },
  ];
}

export function createDesktopContextMenuTemplate(
  p: {
    isEditable: boolean; selectionText: string; misspelledWord?: string; dictionarySuggestions?: readonly string[];
    editFlags?: Partial<Record<"canUndo" | "canRedo" | "canCut" | "canCopy" | "canPaste" | "canDelete" | "canSelectAll" | "canEditRichly", boolean>>;
  },
  o: {
    locale?: DesktopLocale; hasClipboardContent?: boolean; copyLinkUrl?: string;
    onPaste?: () => void; onReplaceMisspelling?: (s: string) => void; onCopyLink?: (url: string) => void;
  } = {},
): Item[] {
  const f = p.editFlags ?? {}, t = (k: Key) => desktopShellText(k, o.locale);
  const edit = (role: RoleKey, enabled?: boolean): Item => ({ role, label: t(role), enabled: Boolean(enabled) });
  if (!p.isEditable) {
    return [
      ...(p.selectionText.trim() ? [{ role: "copy" as const, label: t("copy"), enabled: f.canCopy !== false }] : []),
      ...(o.copyLinkUrl && o.onCopyLink ? [{ label: t("copyLink"), click: () => o.onCopyLink!(o.copyLinkUrl!) }] : []),
    ];
  }
  const items: Item[] = [];
  if (p.misspelledWord && p.dictionarySuggestions?.length && o.onReplaceMisspelling) {
    for (const s of p.dictionarySuggestions.slice(0, 5)) items.push({ label: s, click: () => o.onReplaceMisspelling!(s) });
    items.push(SEP);
  }
  const paste: Item = !f.canPaste && o.hasClipboardContent && o.onPaste
    ? { label: t("paste"), enabled: true, click: o.onPaste }
    : edit("paste", f.canPaste);
  return [
    ...items, edit("undo", f.canUndo), edit("redo", f.canRedo), SEP,
    edit("cut", f.canCut), edit("copy", f.canCopy), paste,
    ...(f.canEditRichly ? [edit("pasteAndMatchStyle", f.canPaste)] : []),
    edit("delete", f.canDelete), SEP, edit("selectAll", f.canSelectAll),
  ];
}

type CloseWin = { isDestroyed(): boolean; isFullScreen(): boolean; setFullScreen(f: boolean): void; hide(): void; webContents: { reload(): void } };

export function createMainWindowCloseController(reloadWindowMs = 2_000) {
  let hideAfterFs = false, pendingReload = false, timer: ReturnType<typeof setTimeout> | undefined;
  const clearPendingReload = () => { pendingReload = false; if (timer) { clearTimeout(timer); timer = undefined; } };
  return {
    handleClose(e: { preventDefault(): void }, win: CloseWin, isQuitting: boolean, keepBg = true, onBackgroundClose?: () => void) {
      if (isQuitting) return;
      if (!keepBg) { hideAfterFs = false; return; }
      e.preventDefault();
      if (win.isDestroyed()) return;
      onBackgroundClose?.();
      if (win.isFullScreen()) { hideAfterFs = true; win.setFullScreen(false); } else { hideAfterFs = false; win.hide(); }
    },
    handleLeaveFullScreen(win: CloseWin, isQuitting: boolean) {
      if (!hideAfterFs) return;
      hideAfterFs = false;
      if (!isQuitting && !win.isDestroyed()) win.hide();
    },
    handleFocusOrActivate() { hideAfterFs = false; },
    requestReload(win: CloseWin) {
      if (win.isDestroyed()) return;
      clearPendingReload(); pendingReload = true;
      timer = setTimeout(clearPendingReload, reloadWindowMs); timer.unref?.();
      win.webContents.reload();
    },
    clearPendingReload,
    handleWillPreventUnload(e: { preventDefault(): void }, isQuitting: boolean, confirmReload: () => boolean, keepBg = true, confirmClose = confirmReload) {
      if (isQuitting || (!pendingReload && keepBg)) { if (isQuitting) clearPendingReload(); e.preventDefault(); return; }
      const confirm = pendingReload ? (clearPendingReload(), confirmReload) : confirmClose;
      if (confirm()) e.preventDefault();
    },
  };
}
