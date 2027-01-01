import fs from "node:fs";
import { isAbsolute, join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import {
  app, BrowserWindow, clipboard, desktopCapturer, dialog, ipcMain, Menu, nativeImage,
  nativeTheme, Notification, powerMonitor, screen, session, shell, systemPreferences, Tray,
} from "electron";
import { RECOVERY_DATA_VERSION as STATE_VER, RecoveryManager, readReleaseIdentity, readStateMarker, verifyInstalledRelease } from "@kulo/recovery";
import { bindDesktopRuntime, createReleaseFollowup } from "./runtime-health.js";
import { isMacReleaseHealth, type KuloDesktopUpdateStatus, type RemoteDeviceUpdateResult, type RemoteDeviceUpdateStatusReport } from "@kulo/protocol";
import { buildRuntimeEnvironment } from "./runtime-config.js";
import { startNodeService, type NodeService } from "./child-service.js";
import { chooseDataUnlock } from "./data-unlock.js";
import * as cfg from "./desktop-config.js";
import { registerTrustedIpc, writeSecureFileSync } from "./desktop-fs.js";
import * as menu from "./desktop-menu.js";
import { configureDesktopDirectoryPickerHandlers, createDesktopDirectoryPicker } from "./directory-picker.js";
import { configureDesktopPreferenceHandlers, createDesktopPreferencesStore, DESKTOP_PREFERENCES_CHANNELS } from "./desktop-preferences.js";
import { configureDesktopUpdaterHandlers, createDesktopUpdaterController, DESKTOP_UPDATER_CHANNELS } from "./desktop-updater.js";
import { desktopUpdatePrompt } from "./desktop-update-consent.js";
import { createDesktopTrayController, loadDesktopTrayIcon } from "./desktop-tray.js";
import { createDesktopFileActions, type DesktopFileConnection } from "./file-actions.js";
import { createDesktopNotificationPermission, createDesktopNotifications, formatDockBadgeText, normalizeDesktopBadgeCount } from "./notifications.js";
import { configureDesktopSystemPermissionHandlers, createDesktopSystemPermissions } from "./system-permissions.js";
import { configureDesktopMediaPermissions } from "./media-permissions.js";
import { createDesktopIntentQueue, DesktopStartupReady, tryAttachExternalHostRuntime, type DesktopBootIntent } from "./shell-lifecycle.js";
import { configureDesktopUiFailureHandler } from "./ui-failure.js";
import { createBufferedDesktopLogger } from "./desktop-log.js";
import { createDesktopWindowStateStore } from "./window-state.js";

const execFileAsync = promisify(execFile), plat = process.platform;
interface RuntimeReady { url: string; token: string; mcpAppSandboxOrigin?: string; release?: unknown }
interface ShellState {
  runtime?: NodeService<RuntimeReady>; devServer?: NodeService<string>; dev?: cfg.DevelopmentMode;
  watcher?: fs.FSWatcher; origin?: string; csp?: string; token?: string; conn?: DesktopFileConnection;
  failure?: Error; recovery?: RecoveryManager; attempt?: Awaited<ReturnType<RecoveryManager["prepareLaunch"]>>;
  recoveryFor?: string; rolledBackFrom?: string; requestId: string; transition: Promise<void>;
  quitting: boolean; booting: boolean; ready: boolean; dialog: boolean; attached: boolean; attachedPid?: number;
}

const identity = cfg.resolveDesktopAppIdentity(), appName = identity.appName, dataDir = app.getPath("userData");
const statusFile = join(dataDir, "desktop-status.json"), logger = createBufferedDesktopLogger(dataDir);
const assetsDir = fileURLToPath(new URL("../assets", import.meta.url));
const uiReady = new DesktopStartupReady(), closeCtrl = menu.createMainWindowCloseController(), bootIntentQueue = createDesktopIntentQueue();

let window: BrowserWindow | undefined;
let remoteUpdateListener: ((status: KuloDesktopUpdateStatus) => void) | undefined;
let remoteUpdating = false;
const st: ShellState = {
  requestId: "", transition: Promise.resolve(), quitting: false, booting: false, ready: false, dialog: false, attached: false,
};

const errMsg = (e: unknown, fb = "未知错误") => (e instanceof Error ? e.message : fb);
const log = (msg: string) => logger.write(msg, st.token);
const flushLog = () => { try { logger.flushSync(); } catch { /* ignore */ } };
const writeStatus = (f: string, v: unknown) => writeSecureFileSync(f, JSON.stringify(v), { prefix: "desktop-status" });
const liveWin = () => (window && !window.isDestroyed() ? window : undefined);
const reqWin = () => { const w = liveWin(); if (!w) throw new Error("窗口已关闭。"); return w; };
const isFocused = () => Boolean(liveWin()?.isVisible() && liveWin()?.isFocused());
const resolveWindowBackgroundColor = (dark: boolean): "#111111" | "#ffffff" => (dark ? "#111111" : "#ffffff");
const bgRun = () => prefs.get().backgroundRunning;
const locale = () => prefs.get().locale;
const t = (k: menu.DesktopShellTextKey) => menu.desktopShellText(k, locale());
const runCmd = (command: menu.DesktopAppCommand) => dispatchIntent({ type: "command", command });
const trusted = (origin: string | undefined) => {
  if (!origin || !st.origin) return false;
  try { return new URL(origin).origin === st.origin; } catch { return false; }
};
const send = (ch: string, payload: unknown) => { const w = liveWin(); if (w && trusted(w.webContents.mainFrame?.origin)) w.webContents.send(ch, payload); };
const trayIcon = (badge: boolean) => {
  const dark = plat === "win32" ? nativeTheme.shouldUseDarkColorsForSystemIntegratedUI : nativeTheme.shouldUseDarkColors;
  const c = cfg.resolveDesktopTrayIconChoice(assetsDir, plat, badge, dark);
  return loadDesktopTrayIcon(c.iconPath, (f) => nativeImage.createFromPath(f), plat, { template: c.template });
};

const trayController = createDesktopTrayController({
  appName, platform: plat, getLocale: locale, createTray: () => new Tray(trayIcon(false)), resolveIcon: trayIcon,
  buildMenu: (tpl) => Menu.buildFromTemplate(tpl), onFocusWindow: focusWindow,
  onNewTopic: () => runCmd("new-topic"), onOpenSettings: () => runCmd("open-settings"), onQuit: () => app.quit(), onLog: log,
});
const prefs = createDesktopPreferencesStore({
  dataDir, onLog: log,
  onChange: (next) => {
    trayController.sync(next.backgroundRunning); updateMenu();
    if (!next.notifications.badge) applyBadge(0);
    if (!next.backgroundRunning && liveWin() && !liveWin()!.isVisible()) focusWindow();
    send(DESKTOP_PREFERENCES_CHANNELS.changed, next);
  },
});
const winState = createDesktopWindowStateStore({ dataDir, onLog: log });
const fileActions = createDesktopFileActions({
  dataDir, connection: () => st.conn, openPath: (f) => shell.openPath(f), openExternal: (u) => shell.openExternal(u),
  showItemInFolder: (file) => shell.showItemInFolder(file),
  chooseSavePath: async (name) => {
    const r = await dialog.showSaveDialog(reqWin(), { defaultPath: join(app.getPath("downloads"), name) });
    return r.canceled ? undefined : r.filePath;
  },
});
const dirPicker = createDesktopDirectoryPicker({
  homeDirectory: () => app.getPath("home"),
  chooseDirectory: async (defaultPath) => {
    const r = await dialog.showOpenDialog(reqWin(), { ...(defaultPath ? { defaultPath } : {}), properties: ["openDirectory", "createDirectory"] });
    return r.canceled ? undefined : r.filePaths[0];
  },
});
const sysPerms = createDesktopSystemPermissions({
  platform: plat, mediaStatus: (kind) => systemPreferences.getMediaAccessStatus(kind),
  askForMedia: (kind) => systemPreferences.askForMediaAccess(kind), openExternal: (u) => shell.openExternal(u),
  app: {
    packaged: app.isPackaged, execPath: process.execPath,
    ownsRuntime: () => !st.attached && !st.dev && Boolean(st.runtime?.child.connected),
    showItemInFolder: (path) => shell.showItemInFolder(path),
  },
});
const updater = createDesktopUpdaterController({
  currentVersion: app.getVersion(),
  currentDataVersion: STATE_VER,
  isPackaged: app.isPackaged,
  isDevMode: () => Boolean(st.dev),
  isAttached: () => st.attached,
  getAutoUpdate: () => prefs.get().autoUpdate,
  appRoot: app.getAppPath(),
  dataDir,
  nodePath: app.isPackaged ? cfg.resolvePackagedNodePath(process.resourcesPath, plat) : process.env.KULO_DESKTOP_NODE_PATH,
  execPath: process.execPath,
  bundleId: identity.bundleId,
  platform: plat,
  confirmInstall: async review => {
    if (st.quitting || st.attached) return false;
    const answer = await dialog.showMessageBox(desktopUpdatePrompt(review, locale()));
    return answer.response === 0 && !st.quitting && !st.attached;
  },
  onStatusChange: (next) => {
    send(DESKTOP_UPDATER_CHANNELS.changed, next);
    remoteUpdateListener?.(next);
  },
  onQuit: () => app.quit(),
  onLog: log,
});

const notificationPermission = createDesktopNotificationPermission(() => st.quitting ? undefined : st.conn);
let badgeGeneration = 0;
function applyBadge(count: number) {
  const version = ++badgeGeneration;
  if (!count) { publishBadge(0); return; }
  return notificationPermission.authorize(() => {
    if (version !== badgeGeneration) return false;
    publishBadge(count);
    return true;
  });
}

function publishBadge(count: number) {
  // The renderer reconciles individual replies with Hub reads. Focusing a window
  // (for example, on Settings) says nothing about which replies were viewed.
  const n = prefs.get().notifications.badge ? (normalizeDesktopBadgeCount(count) ?? 0) : 0;
  if (plat === "darwin") app.dock?.setBadge(formatDockBadgeText(n));
  else if (typeof app.setBadgeCount === "function") app.setBadgeCount(n);
  trayController.setBadge(n);
}

const notifs = createDesktopNotifications({
  authorize: notificationPermission.authorize,
  isSupported: () => Notification.isSupported(), isWindowFocused: isFocused, getPreferences: () => prefs.get().notifications,
  showNotification: (p, onClick, track) => {
    const n = new Notification({ title: p.title, ...(p.body ? { body: p.body } : {}), silent: p.silent });
    const drop = track(n);
    n.on("click", () => { drop(); onClick(); });
    n.on("close", drop);
    n.on("failed", drop);
    n.show();
  },
  onFocusWindow: (topicId, eventId) => { focusWindow(); if (topicId) dispatchIntent({ type: "notification-open", topicId, eventId }); },
});

function invalidateNotifications(change: unknown) {
  if (typeof change === "string" && change) return notifs.cancel(change);
  if (change === null) { notifs.reset(); notificationPermission.invalidate(); }
  else if (typeof change === "number" && Number.isSafeInteger(change) && change >= 0) {
    notifs.cancel();
    notificationPermission.invalidate(change);
  } else throw new Error("通知更新参数无效。");
  applyBadge(0);
}

function focusWindow() {
  const w = liveWin();
  if (!w || (st.booting && !st.ready)) return;
  closeCtrl.handleFocusOrActivate();
  if (w.isMinimized()) w.restore();
  winState.reveal(w); w.focus(); app.focus({ steal: true });
}
function dispatchIntent(intent: DesktopBootIntent) {
  if (st.quitting || st.dialog) return;
  if (st.booting || !st.ready) {
    if (intent.type === "notification-open" || menu.shouldRevealWindowForCommand(intent.command)) bootIntentQueue.enqueue(intent);
    return;
  }
  if (intent.type === "notification-open") { send("kulo:notification-open", { topicId: intent.topicId, eventId: intent.eventId }); return; }
  const w = liveWin();
  if (!w) return;
  if (!w.isVisible()) { if (!menu.shouldRevealWindowForCommand(intent.command)) return; focusWindow(); }
  send("kulo:app-command", intent.command);
}
function flushPendingBootIntent() {
  try { bootIntentQueue.flush(dispatchIntent); }
  catch (e) { bootIntentQueue.clear(); log(`执行启动期桌面操作失败：${errMsg(e)}`); }
}
async function openExternal(value: string) {
  const target = cfg.externalHttpUrl(value, st.token);
  if (target) try { await shell.openExternal(target); } catch { dialog.showErrorBox("无法打开链接", "请检查系统默认浏览器。"); }
}

function configureSession() {
  const ses = session.fromPartition(identity.sessionPartition);
  ses.webRequest.onHeadersReceived((d, cb) => {
    const responseHeaders = { ...d.responseHeaders };
    const w = liveWin();
    if (st.csp && w && d.webContentsId === w.webContents.id && trusted(d.url) && d.resourceType === "mainFrame") {
      responseHeaders["Content-Security-Policy"] = [st.csp]; responseHeaders["Referrer-Policy"] = ["no-referrer"];
    }
    cb({ responseHeaders });
  });
  ses.webRequest.onBeforeSendHeaders((d, cb) => {
    const requestHeaders = { ...d.requestHeaders };
    const w = liveWin();
    if (st.token && cfg.shouldAuthorizeDesktopRequest(d, st.origin, w?.webContents.id, w?.webContents.mainFrame)) {
      requestHeaders.Authorization = `Bearer ${st.token}`;
    }
    cb({ requestHeaders });
  });
  configureDesktopMediaPermissions(ses, {
    platform: plat, owner: liveWin, trusted, locale, systemPreferences, desktopCapturer, log,
    popup: (w, items, onClose) => Menu.buildFromTemplate(items).popup({ window: w, callback: onClose }),
  });
}

function createWindow(): BrowserWindow {
  const existing = liveWin();
  if (existing) return existing;
  const launch = winState.resolveLaunchOptions(screen.getAllDisplays(), screen.getPrimaryDisplay());
  const icon = cfg.resolveWindowIconPath(assetsDir, plat);
  const w = new BrowserWindow({
    title: appName, ...(icon ? { icon } : {}), ...cfg.desktopWindowChrome(plat),
    ...(launch.x !== undefined && launch.y !== undefined ? { x: launch.x, y: launch.y } : {}),
    width: launch.width, height: launch.height, minWidth: launch.minWidth, minHeight: launch.minHeight, show: false,
    backgroundColor: resolveWindowBackgroundColor(nativeTheme.shouldUseDarkColors),
    webPreferences: {
      partition: identity.sessionPartition, contextIsolation: true, nodeIntegration: false, sandbox: true,
      webSecurity: true, preload: fileURLToPath(new URL("./preload.cjs", import.meta.url)),
    },
  });
  window = w; winState.attach(w, launch);
  const wc = w.webContents;
  configureDesktopUiFailureHandler({
    contents: wc, rendererOrigin: () => st.origin, isBooting: () => st.booting, isQuitting: () => st.quitting,
    failStartup: (e) => { st.failure = e; bootIntentQueue.clear(); uiReady.cancel(e); },
    reload: () => {
      const target = liveWin();
      if (!target || !st.origin || target.isDestroyed()) throw new Error("窗口不可用。");
      closeCtrl.clearPendingReload();
      return target.loadURL(st.origin);
    },
    recover, checkFailed: () => log("界面状态检查未完成。"), onErrorLog: log,
  });
  wc.setWindowOpenHandler(({ url }) => { void openExternal(url); return { action: "deny" }; });
  wc.on("will-navigate", (e, url) => { if (!trusted(url)) { e.preventDefault(); void openExternal(url); } });
  wc.on("will-redirect", (e, url) => { if (!trusted(url)) { e.preventDefault(); void openExternal(url); } });
  wc.on("will-attach-webview", (e) => e.preventDefault());
  let ctxSeq = 0;
  wc.on("context-menu", (_e, p) => {
    if (w.isDestroyed() || !trusted(wc.mainFrame?.origin)) return;
    const seq = ++ctxSeq, copyLinkUrl = p.linkURL ? cfg.externalHttpUrl(p.linkURL, st.token) : undefined;
    const popup = (hasClipboardContent: boolean) => {
      if (seq !== ctxSeq || w.isDestroyed() || !trusted(wc.mainFrame?.origin)) return;
      const tpl = menu.createDesktopContextMenuTemplate(p, {
        locale: locale(), hasClipboardContent, copyLinkUrl,
        onPaste: () => { if (!w.isDestroyed()) wc.paste(); },
        onReplaceMisspelling: (s) => { if (!w.isDestroyed()) wc.replaceMisspelling(s); },
        onCopyLink: (u) => { void clipboard.writeText(u).catch((e: unknown) => log(`复制链接失败：${errMsg(e)}`)); },
      });
      if (tpl.length) Menu.buildFromTemplate(tpl).popup({ window: w });
    };
    if (!p.isEditable || p.editFlags.canPaste) return popup(false);
    void clipboard.read().then((xs) => popup(xs.some((i) => i.types.length > 0)), (e: unknown) => { log(`读取剪贴板状态失败：${errMsg(e)}`); popup(false); });
  });
  wc.on("did-start-navigation", (d) => { if (d.isMainFrame && !d.isSameDocument) closeCtrl.clearPendingReload(); });
  wc.on("will-prevent-unload", (e) => {
    const ask = (ok: menu.DesktopShellTextKey, msg: menu.DesktopShellTextKey, detail: menu.DesktopShellTextKey) =>
      dialog.showMessageBoxSync(w, { type: "question", buttons: [t(ok), t("cancel")], defaultId: 1, cancelId: 1, title: appName, message: t(msg), detail: t(detail) }) === 0;
    closeCtrl.handleWillPreventUnload(e, st.quitting, () => ask("reload", "reloadWarnTitle", "reloadWarnDetail"), bgRun(), () => ask("discardQuit", "quitWarnTitle", "quitWarnDetail"));
  });
  // macOS can emit "hide" merely because another window covers this one.
  w.on("close", (e) => closeCtrl.handleClose(e, w, st.quitting, bgRun(), () => {
    if (liveWin() === w && !wc.isDestroyed()) send("kulo:stop-sharing", undefined);
  }));
  w.on("leave-full-screen", () => closeCtrl.handleLeaveFullScreen(w, st.quitting));
  w.on("closed", () => { closeCtrl.clearPendingReload(); if (window === w) { window = undefined; st.ready = false; } });
  wc.on("render-process-gone", (_e, d) => { log(`界面进程退出：${d.reason}`); if (!st.quitting) void recover("界面进程已退出，请重新打开窗口。"); });
  return w;
}

function updateMenu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate(menu.createDesktopMenuTemplate({
    appName, platform: plat, locale: locale(), showUseInstalled: Boolean(app.isPackaged && st.dev),
    onFocusWindow: focusWindow, onOpenDataDir: () => { void shell.openPath(dataDir); },
    onOpenLog: () => { flushLog(); void shell.openPath(join(dataDir, "desktop.log")); },
    onRestartServices: () => requestStart(st.dev), onUseInstalled: () => requestStart(undefined),
    onCopyRepair: () => { void copyRepairInstructions(); },
    onCheckForUpdates: () => {
      focusWindow();
      runCmd("open-settings");
      void updater.check({ silent: false });
    },
    onCommand: runCmd,
    onReload: (focused) => { const w = liveWin(); if (w && (!focused || focused === w)) closeCtrl.requestReload(w); else focused?.webContents?.reload(); },
  })));
}

async function copyRepairInstructions() {
  let text = `Kulo 数据目录：${dataDir}`;
  try { text = await (st.recovery ?? new RecoveryManager(dataDir)).repairInstructions(); }
  catch { text += "\n恢复索引无法读取，请使用独立入口检查。"; }
  const launcher = app.isPackaged ? cfg.resolvePackagedRescuePath(process.resourcesPath, plat) : undefined;
  clipboard.writeText(`${text}${launcher ? `\n独立救援入口：${launcher}` : ""}`);
}

async function preparePackagedStateStorage(nodePath: string, appDir: string, manifest: ReturnType<typeof readReleaseIdentity>) {
  if (manifest.dataVersion !== STATE_VER) throw new Error("安装版本与当前数据格式不兼容。");
  const dir = join(dataDir, "hub"), before = readStateMarker(dir, STATE_VER);
  if (before.kind !== "present") return;
  const from = before.marker.version;
  if (from !== 2 && from !== 3) return;
  await verifyInstalledRelease(appDir, manifest);
  const env = buildRuntimeEnvironment(process.env, { dataDir, webDir: join(appDir, manifest.webDir) });
  await execFileAsync(nodePath, [join(appDir, manifest.runtimeEntry), "--prepare-state-storage"], { cwd: dataDir, env, timeout: 30_000, maxBuffer: 1024 * 1024, windowsHide: true });
  const after = readStateMarker(dir, STATE_VER);
  if (after.kind === "present" && after.marker.version === from) return from;
  if (after.kind !== "present" || after.marker.version !== STATE_VER) throw new Error("数据版本在升级期间发生变化。");
}

async function mountRendererWindow({ origin, html, title, dev, sandbox, status, controlDir, beforeReveal }: {
  origin: string; html: string; title: string; dev: boolean; sandbox?: string;
  status: Record<string, unknown>; controlDir?: string; beforeReveal?: () => Promise<void>;
}) {
  st.origin = origin;
  st.csp = cfg.desktopContentSecurityPolicy(html, origin, dev, { mcpAppSandboxOrigin: sandbox });
  const w = createWindow();
  w.webContents.setBackgroundThrottling(!dev);
  try { await Promise.all([w.loadURL(origin), uiReady.wait(w.webContents.id, origin)]); }
  catch (e) { uiReady.cancel(e instanceof Error ? e : new Error("界面启动失败。")); throw e; }
  if (st.quitting) return false;
  if (st.failure) throw st.failure;
  await beforeReveal?.();
  if (st.failure) throw st.failure;
  w.setTitle(title); st.ready = true; focusWindow(); updateMenu();
  writeStatus(statusFile, status);
  if (controlDir) writeStatus(join(controlDir, "ready.json"), status);
  st.booting = false;
  return true;
}

async function stopServices(releaseLease = true) {
  invalidateNotifications(null);
  uiReady.cancel(); st.origin = undefined; st.ready = false; st.attached = false; st.attachedPid = undefined;
  const [vite, hub] = [st.devServer, st.runtime];
  st.devServer = undefined; st.runtime = undefined; st.conn = undefined;
  const failed = (await Promise.allSettled([vite?.close(), hub?.close()])).find((r) => r.status === "rejected");
  if (failed?.status === "rejected") throw failed.reason;
  if (releaseLease && st.attempt && st.recovery) { await st.recovery.markStopped(st.attempt.attemptId); st.attempt = undefined; }
}

function watchDevControl(mode: cfg.DevelopmentMode) {
  const file = join(mode.controlDir, "request.json");
  const consume = () => {
    if (st.quitting || !fs.existsSync(file)) return;
    try {
      const v = JSON.parse(fs.readFileSync(file, "utf8")) as { id?: unknown; action?: unknown };
      if (typeof v.id !== "string" || v.id === st.requestId) return;
      st.requestId = v.id;
      if (v.action === "reload") requestStart(mode); else if (v.action === "quit") app.quit();
    } catch (e) { log(`开发控制请求失败：${errMsg(e, "无效请求")}`); }
  };
  st.watcher = fs.watch(mode.controlDir, (_e, name) => { if (name === "request.json") consume(); });
  consume();
}

async function tryMountAttachedHost(appDir: string) {
  const host = await tryAttachExternalHostRuntime(dataDir);
  if (!host) return false;
  if (st.quitting) return true;
  st.attached = true; st.attachedPid = host.pid; st.token = host.token; st.conn = host; st.origin = host.url;
  createWindow().webContents.setBackgroundThrottling(true);
  const get = (p: string, ms: number) => fetch(host.url + p, { headers: { Authorization: `Bearer ${host.token}` }, signal: AbortSignal.timeout(ms) });
  const [fetched, sandbox] = await Promise.all([
    get("/", 5_000).then((r) => (r.ok ? r.text() : "")).catch(() => ""),
    get("/api/mcp-apps/config", 2_000).then(async (r) => (r.ok ? cfg.localHttpOrigin((await r.json() as { sandboxOrigin?: unknown }).sandboxOrigin) : undefined)).catch(() => undefined),
  ]);
  if (st.quitting) return true;
  const fb = join(appDir, "web/dist/index.html"), html = fetched || (fs.existsSync(fb) ? fs.readFileSync(fb, "utf8") : "");
  if (!await mountRendererWindow({
    origin: host.url, html, title: appName, dev: false, sandbox,
    status: { pid: process.pid, mode: "attached", hubOrigin: host.url, rendererOrigin: host.url },
  })) return true;
  flushPendingBootIntent();
  log(`${appName} 已附着到外部主机服务（${host.url}）。`);
  return true;
}

async function startServices(mode: cfg.DevelopmentMode | undefined) {
  st.booting = true; st.failure = undefined;
  if (st.dev?.controlDir !== mode?.controlDir) { st.watcher?.close(); st.watcher = undefined; if (mode) watchDevControl(mode); }
  st.dev = mode;
  await stopServices();
  if (st.quitting) return;
  const appDir = app.getAppPath(), ver = app.getVersion(), rec = () => st.recovery;
  if (!mode && await tryMountAttachedHost(appDir)) return;
  const nodePath = app.isPackaged ? cfg.resolvePackagedNodePath(process.resourcesPath, plat) : process.env.KULO_DESKTOP_NODE_PATH;
  if (!nodePath || !isAbsolute(nodePath)) throw new Error("未找到 Kulo 自带的 Node 运行环境。");
  fs.accessSync(nodePath, plat === "win32" ? fs.constants.F_OK : fs.constants.X_OK);
  if (app.isPackaged && !mode) {
    const manifest = readReleaseIdentity(appDir);
    const from = await preparePackagedStateStorage(nodePath, appDir, manifest);
    const mgr = st.recovery ?? new RecoveryManager(dataDir, { shellVersion: ver, nodeMajor: manifest.nodeMajor });
    if (!st.recovery && !from) await mgr.initializeBaseline(appDir, manifest);
    st.recovery = mgr;
    st.attempt = from ? await mgr.prepareProtectedUpgrade(appDir, manifest, from) : await mgr.prepareLaunch();
  }
  const root = st.attempt?.root ?? appDir, pick = (d: string, p: string) => join(mode ? mode.root : root, mode ? d : p);
  const webDir = pick("packages/web/dist", st.attempt?.manifest.webDir ?? "web/dist");
  const entry = pick("packages/desktop/dist/runtime.js", st.attempt?.manifest.runtimeEntry ?? "dist/runtime.js");
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const env = buildRuntimeEnvironment(process.env, { dataDir, webDir, ...(!mode ? { appRoot: root, trustedRoot: appDir, shellVersion: ver } : {}) });
  const spawnSvc = <T>(e: string, ev: NodeJS.ProcessEnv, validateReady: (m: unknown) => T | undefined, onExit: (c: number | null, s: NodeJS.Signals | null) => void) =>
    startNodeService<T>({
      nodePath, entry: e, cwd: dataDir, env: ev, onOutput: (s) => log(s.trimEnd()), validateReady, onExit,
      onDataUnlock: e === entry ? async failed => {
        const choice = await chooseDataUnlock(dialog, failed, locale() === "en");
        if (choice.action === "exit" && !st.quitting) app.quit();
        return choice;
      } : undefined,
    });
  const service = spawnSvc<RuntimeReady>(entry, env, (m) => {
    if (!m || typeof m !== "object") return;
    const v = m as { type?: unknown; url?: unknown; token?: unknown; mcpAppSandboxOrigin?: unknown };
    const url = cfg.localHttpOrigin(v.url), sb = cfg.localHttpOrigin(v.mcpAppSandboxOrigin);
    if (v.type === "ready" && url && typeof v.token === "string" && /^[a-f0-9]{64}$/.test(v.token)) {
      return { url, token: v.token, release: (m as RuntimeReady).release, ...(sb && sb !== url ? { mcpAppSandboxOrigin: sb } : {}) };
    }
  }, (c, s) => { log(`Hub 进程退出：${c ?? s}`); if (!st.quitting && !st.booting && st.runtime === service) void recover("后台服务已退出。"); });
  st.runtime = service; createWindow().webContents.setBackgroundThrottling(!mode);
  if (st.attempt && rec() && service.child.pid) await rec()!.trackProcess(st.attempt.attemptId, service.child.pid);
  const ready = await service.ready;
  if (st.quitting) return;
  const binding = bindDesktopRuntime(st.attempt, service.child.pid, ready.release);
  st.token = ready.token; st.conn = ready;
  const html = fs.readFileSync(join(webDir, "index.html"), "utf8");
  service.child.on("message", (m: unknown) => {
    const msg = m as { type?: unknown; mcpAppSandboxOrigin?: unknown; requestId?: unknown; expectedVersion?: unknown; expectedMacHealth?: unknown } | null;
    if (msg?.type === "remote-update-request" && typeof msg.requestId === "string" && st.runtime === service && !st.quitting) {
      const requestId = msg.requestId;
      const sendReply = (result: RemoteDeviceUpdateResult) => {
        if (st.runtime === service && service.child.connected) {
          service.child.send({ type: "remote-update-reply", requestId, result }, () => {});
        }
      };
      const sendStatus = (status: RemoteDeviceUpdateStatusReport) => {
        if (st.runtime === service && service.child.connected) {
          service.child.send({ type: "remote-update-status", status }, () => {});
        }
      };
      const curStatus = updater.getStatus();
      if (!app.isPackaged || Boolean(st.dev) || !curStatus.canAutoApply || curStatus.state === "unconfigured") {
        sendReply({ status: "failed", errorCode: "update_unconfigured", error: "此桌面端未配置在线更新信任信息。" });
        return;
      }
      if (remoteUpdating) {
        sendReply({ status: "failed", errorCode: "update_in_progress", error: "此桌面端正在执行更新，请稍候。" });
        return;
      }
      const expectedVersion = typeof msg.expectedVersion === "string" ? msg.expectedVersion : undefined;
      const expectedMacHealth = msg.expectedMacHealth;
      if (expectedMacHealth !== undefined && !isMacReleaseHealth(expectedMacHealth, expectedVersion)) {
        sendReply({ status: "failed", errorCode: "update_failed", error: "所选 Mac 更新包信息不完整，请重新检查更新。" });
        return;
      }
      remoteUpdating = true;
      sendReply({ status: "accepted", version: app.getVersion(), ...(expectedVersion ? { targetVersion: expectedVersion } : {}) });
      const prevListener = (next: KuloDesktopUpdateStatus) => {
        if (next.state === "checking" || next.state === "downloading" || next.state === "verifying") {
          sendStatus({
            state: next.state,
            ...(next.availableVersion ? { targetVersion: next.availableVersion } : {}),
            ...(next.downloadedBytes !== undefined ? { downloadedBytes: next.downloadedBytes } : {}),
            ...(next.totalBytes !== undefined ? { totalBytes: next.totalBytes } : {}),
          });
        } else if (next.state === "error") {
          sendStatus({ state: "error", ...(next.availableVersion ? { targetVersion: next.availableVersion } : {}), error: next.error ?? "远程更新失败。" });
        }
      };
      remoteUpdateListener = prevListener;
      void (async () => {
        try {
          let cur = updater.getStatus();
          if (cur.state !== "ready") {
            cur = await updater.check({ silent: false });
            if (cur.state === "available") cur = await updater.download();
          }
          if (cur.state === "up-to-date") {
            sendStatus({ state: "up-to-date", targetVersion: app.getVersion() });
            return;
          }
          if (cur.state === "ready") {
            await updater.applyAndRestart({
              expectedVersion, expectedMacHealth,
              stillCurrent: () => st.runtime === service && service.child.connected && !st.quitting,
              onHandoff: async (targetVersion, macHealth) => {
                sendStatus({ state: "restarting", targetVersion, macHealth });
                await new Promise((r) => setTimeout(r, 250));
              },
            });
            return;
          }
          if (cur.state === "error") {
            sendStatus({ state: "error", error: cur.error ?? "远程更新失败。" });
          } else {
            sendStatus({ state: "error", error: "此桌面端暂无法自动完成远程升级。" });
          }
        } catch (err) {
          sendStatus({ state: "error", error: errMsg(err, "远程更新失败。") });
        } finally {
          if (remoteUpdateListener === prevListener) remoteUpdateListener = undefined;
          remoteUpdating = false;
        }
      })();
      return;
    }
    if (msg?.type !== "data-restarted" || st.runtime !== service || !st.origin || st.quitting) return;
    const sandbox = cfg.localHttpOrigin(msg.mcpAppSandboxOrigin);
    st.csp = cfg.desktopContentSecurityPolicy(html, st.origin, Boolean(mode), { mcpAppSandboxOrigin: sandbox !== ready.url ? sandbox : undefined });
  });
  let uiOrigin = ready.url;
  if (mode) {
    const server = spawnSvc<string>(
      join(mode.root, "packages/desktop/scripts/dev-server.mjs"),
      { ...env, KULO_DESKTOP_DEV_ROOT: mode.root, KULO_DESKTOP_HUB_URL: ready.url },
      (m) => (m && typeof m === "object" && (m as { type?: unknown }).type === "ready" ? cfg.localHttpOrigin((m as { url?: unknown }).url) : undefined),
      () => { if (!st.quitting && !st.booting && st.devServer === server) void recover("开发服务器已退出。"); },
    );
    st.devServer = server; uiOrigin = await server.ready;
    if (st.quitting) return;
  }
  const rolledFrom = st.rolledBackFrom;
  const rolledBack = Boolean(st.attempt?.recovered || rolledFrom);
  const status = {
    pid: process.pid, mode: mode ? "development" : "installed", hubOrigin: ready.url, rendererOrigin: uiOrigin,
    ...(st.attempt ? { compositionId: st.attempt.releaseId } : {}), ...binding, ...(rolledBack && { recovered: true }),
  };
  if (!await mountRendererWindow({
    origin: uiOrigin, html,
    title: mode ? `${appName} · 开发模式` : appName, dev: Boolean(mode),
    sandbox: ready.mcpAppSandboxOrigin, status, controlDir: mode?.controlDir,
    beforeReveal: async () => {
      if (service.child.exitCode !== null || service.child.signalCode !== null) throw new Error("后台服务在界面就绪前退出。");
      if (st.attempt && rec()) await rec()!.markReady(st.attempt.attemptId);
    },
  })) return;
  flushPendingBootIntent();
  const launch = st.attempt;
  if (binding && !rolledBack && launch?.previousReleaseId && launch.previousReleaseId !== launch.releaseId && service.child.connected) {
    const followup = createReleaseFollowup(launch.releaseId);
    const receive = (m: unknown) => {
      if (st.runtime !== service || !st.ready || st.quitting) return;
      const update = followup(m);
      if (!update) return;
      const { reset, ...evidence } = update;
      if (reset) service.child.off("message", receive);
      try { writeStatus(statusFile, reset ? status : { ...status, ...evidence }); }
      catch { log("无法保存新版本的回复核验结果。"); }
    };
    service.child.on("message", receive);
    service.child.send({ type: "check-release-delivery", requestId: launch.releaseId }, err => {
      if (err) log("新版本的回复核验未能启动。");
    });
  }
  st.rolledBackFrom = undefined;
  const verTag = st.attempt ? `，版本 ${st.attempt.releaseId}${rolledBack ? "（已自动回退）" : ""}` : "";
  log(`${appName} 已启动（${status.mode}${verTag}）。`);
  if (rolledBack && !mode && Notification.isSupported()) {
    const body = locale() === "en"
      ? "An error occurred in the previous version, so Kulo temporarily fell back to an earlier version. Check desktop.log for details."
      : `${rolledFrom ? `版本 ${rolledFrom} ` : "当前版本"}发生异常，已自动回退到上一可用版本，详情请查看桌面日志。`;
    await notifs.notify({ title: appName, body, force: true });
  }
}

async function recover(message: string) {
  if (st.dialog || st.quitting) return;
  if (st.recovery && st.attempt && !st.dev) {
    if (st.recoveryFor === st.attempt.attemptId) return;
    st.recoveryFor = st.attempt.attemptId;
    return requestStart(undefined, { attemptId: st.attempt.attemptId, error: new Error(message) });
  }
  await showRecoveryDialog();
}
async function showRecoveryDialog() {
  if (st.dialog || st.quitting) return;
  st.dialog = true; bootIntentQueue.clear();
  const r = await dialog.showMessageBox({ type: "error", title: appName, message: "Kulo 暂时无法启动。", buttons: ["重试修复", "复制修复信息", "退出"], defaultId: 0, cancelId: 2 });
  st.dialog = false;
  if (r.response === 0) requestStart(st.dev); else { if (r.response === 1) await copyRepairInstructions(); app.quit(); }
}
async function recordFailed(error: unknown) {
  const failed = st.attempt; await stopServices(false);
  if (!failed || !st.recovery) return false;
  st.attempt = undefined;
  const next = await st.recovery.markFailed(failed.attemptId, error);
  if (next) st.rolledBackFrom = failed.releaseId;
  log(next
    ? `版本 ${failed.releaseId} 异常（${errMsg(error)}），已回退到 ${next.id}。`
    : `版本 ${failed.releaseId} 异常（${errMsg(error)}），无可用回退版本。`);
  return next !== null;
}
function requestStart(mode: cfg.DevelopmentMode | undefined, failure?: { attemptId: string; error: Error }) {
  st.transition = st.transition.then(async () => {
    if (st.quitting) return;
    try {
      if (failure && st.attempt?.attemptId !== failure.attemptId) return;
      if (failure && !await recordFailed(failure.error)) throw failure.error;
      for (let i = 0; i < 3; i++) {
        try { await startServices(mode); return; }
        catch (e) { st.booting = false; bootIntentQueue.clear(); if (st.quitting) return; if (mode || !await recordFailed(e) || i === 2) throw e; }
      }
    } catch (e) {
      st.booting = false; st.rolledBackFrom = undefined; bootIntentQueue.clear();
      await stopServices().catch((c: unknown) => log(errMsg(c, "后台关闭失败。")));
      log(errMsg(e, "Kulo 启动失败。")); flushLog();
      if (!st.quitting) await showRecoveryDialog();
    } finally { if (failure && st.recoveryFor === failure.attemptId) st.recoveryFor = undefined; }
  });
}

if (!app.requestSingleInstanceLock() || process.argv.includes("--kulo-quit")) {
  app.quit();
} else {
  writeStatus(statusFile, { pid: process.pid, mode: "starting" });
  app.on("second-instance", (_e, args) => {
    if (args.includes("--kulo-quit")) return app.quit();
    if (app.isPackaged) {
      if (cfg.hasDevelopmentModeArgs(args)) log("已忽略正式版客户端上的开发模式参数。");
      else focusWindow();
      return;
    }
    try { const mode = cfg.parseDevelopmentMode(args, { allow: true }); if (mode) requestStart(mode); else focusWindow(); }
    catch (e) { dialog.showErrorBox("无法进入开发模式", errMsg(e, "无效开发配置。")); }
  });
  app.on("activate", focusWindow);
  app.on("window-all-closed", () => { if (!st.quitting && !st.booting && !st.dialog && !bgRun()) app.quit(); });
  app.on("before-quit", (e) => {
    e.preventDefault();
    if (st.quitting) return;
    st.quitting = true; bootIntentQueue.clear(); winState.flush(); winState.detach();
    updater.dispose(); notifs.dispose(); applyBadge(0); trayController.dispose(); st.watcher?.close(); st.watcher = undefined;
    void Promise.all([stopServices(), fileActions.close()]).then(async () => {
      fs.rmSync(statusFile, { force: true }); await logger.flush().catch(() => {}); flushLog(); app.exit(0);
    }).catch((err: unknown) => { log(errMsg(err, "后台关闭失败。")); flushLog(); app.exit(1); });
  });
  process.once("exit", flushLog);
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => app.quit());
  void app.whenReady().then(() => {
    const ipcCtx = { ipc: ipcMain, owner: () => window, rendererOrigin: () => st.origin };
    configureSession();
    registerTrustedIpc({
      ...ipcCtx, denied: "无法从此页面打开文件。",
      routes: [
        { channel: "kulo:open-file", fn: (_e, id, target) => fileActions.openFile(id, target) },
        { channel: "kulo:reveal-file", min: 1, max: 1, fn: (_e, id) => fileActions.revealFile(id) },
        { channel: "kulo:save-file", fn: (_e, id) => fileActions.saveFile(id) },
        { channel: "kulo:save-protected-data", min: 3, max: 3, fn: (_e, kind, version, rotate) => fileActions.saveProtectedData(kind, version, rotate) },
        { channel: "kulo:ui-ready", fn: (e) => { uiReady.acknowledge(e.sender.id, e.senderFrame!.origin); } },
        { channel: "kulo:notify", fn: (_e, p) => notifs.notify(p) },
        { channel: "kulo:notifications-invalidate", min: 1, max: 1, fn: (_e, change) => invalidateNotifications(change) },
        { channel: "kulo:badge-set", fn: (_e, v) => { const n = normalizeDesktopBadgeCount(v); if (n === null) throw new Error("应用角标参数无效。"); return applyBadge(n); } },
      ],
    });
    configureDesktopDirectoryPickerHandlers({ ...ipcCtx, picker: dirPicker });
    configureDesktopPreferenceHandlers({ ...ipcCtx, preferences: prefs });
    configureDesktopUpdaterHandlers({ ...ipcCtx, updater });
    configureDesktopSystemPermissionHandlers({ ...ipcCtx, permissions: sysPerms });
    updater.start();
    trayController.sync(bgRun());
    if (plat === "win32") screen.on("display-metrics-changed", (_event, _display, changes) => {
      if (changes.includes("scaleFactor")) trayController.refreshTheme();
    });
    nativeTheme.on("updated", () => {
      trayController.refreshTheme();
      if (window && !window.isDestroyed()) window.setBackgroundColor(resolveWindowBackgroundColor(nativeTheme.shouldUseDarkColors));
    });
    powerMonitor.on("resume", () => { if (!st.quitting && !st.attached && st.runtime?.child.connected) st.runtime.child.send({ type: "system-resume" }, () => {}); });
    app.setAboutPanelOptions({ applicationName: appName, applicationVersion: app.getVersion(), copyright: "Kulo" });
    const startMode = app.isPackaged
      ? (cfg.hasDevelopmentModeArgs(process.argv) && log("已忽略正式版客户端上的开发模式参数。"), undefined)
      : cfg.parseDevelopmentMode(process.argv, { allow: true });
    updateMenu(); requestStart(startMode);
  }).catch((e: unknown) => { bootIntentQueue.clear(); log(errMsg(e, "无法初始化桌面客户端。")); flushLog(); void showRecoveryDialog(); });
}
