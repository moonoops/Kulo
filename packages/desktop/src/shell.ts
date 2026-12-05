import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, nativeTheme, Notification, powerMonitor, screen, session, shell, systemPreferences, Tray } from "electron";
import { RecoveryManager, readReleaseIdentity, verifyReleaseIdentity } from "@kulo/recovery";
import { buildRuntimeEnvironment } from "./runtime-config.js";
import { tryAttachExternalHostRuntime } from "./attach-runtime.js";
import { startNodeService, type NodeService } from "./child-service.js";
import { desktopContentSecurityPolicy, desktopWindowChrome, externalHttpUrl, localHttpOrigin, parseDevelopmentMode, resolveDesktopAppIdentity, resolveDesktopDataDirectory, resolveDesktopTrayIconChoice, resolvePackagedNodePath, resolvePackagedRescuePath, resolveWindowIconPath, shouldAuthorizeDesktopRequest, type DevelopmentMode } from "./desktop-config.js";
import { atomicReplaceDesktopFileSync } from "./desktop-fs.js";
import { createDesktopIntentQueue } from "./desktop-intent-queue.js";
import { createDesktopContextMenuTemplate, createDesktopMenuTemplate, createMainWindowCloseController, shouldRevealWindowForCommand, type DesktopAppCommand } from "./desktop-menu.js";
import { configureDesktopDirectoryPickerHandlers, createDesktopDirectoryPicker } from "./directory-picker.js";
import { configureDesktopPreferenceHandlers, createDesktopPreferencesStore, DESKTOP_PREFERENCES_CHANNELS } from "./desktop-preferences.js";
import { createDesktopTrayController, loadDesktopTrayIcon } from "./desktop-tray.js";
import { createDesktopFileActions, isTrustedFileActionSender, type DesktopFileConnection } from "./file-actions.js";
import { createDesktopNotifications, formatDockBadgeText, normalizeDesktopBadgeCount } from "./notifications.js";
import { configureDesktopSystemPermissionHandlers, createDesktopSystemPermissions } from "./system-permissions.js";
import { DesktopStartupReady } from "./startup-ready.js";
import { configureDesktopUiFailureHandler } from "./ui-failure.js";
import { createBufferedDesktopLogger } from "./desktop-log.js";
import { createDesktopWindowStateStore } from "./window-state.js";

const execFileAsync = promisify(execFile);
const DESKTOP_STATE_DATA_VERSION = 3;

async function preparePackagedStateStorageIfNeeded(
  nodePath: string,
  appDir: string,
  manifest: ReturnType<typeof readReleaseIdentity>,
): Promise<void> {
  if (manifest.dataVersion !== DESKTOP_STATE_DATA_VERSION) return;
  const markerPath = path.join(dataDir, "hub", "state-version.json");
  if (!fs.existsSync(markerPath)) return;
  let diskVersion: unknown;
  try {
    const parsed = JSON.parse(fs.readFileSync(markerPath, "utf8")) as { version?: unknown };
    diskVersion = parsed?.version;
  } catch {
    return;
  }
  if (typeof diskVersion !== "number" || !Number.isSafeInteger(diskVersion) || diskVersion < 1 || diskVersion >= DESKTOP_STATE_DATA_VERSION) {
    return;
  }
  await verifyReleaseIdentity(appDir, manifest);
  const env = buildRuntimeEnvironment(process.env, {
    dataDir,
    webDir: path.join(appDir, manifest.webDir),
  });
  await execFileAsync(
    nodePath,
    [path.join(appDir, manifest.runtimeEntry), "--prepare-state-storage"],
    { cwd: dataDir, env, timeout: 30_000, maxBuffer: 1024 * 1024, windowsHide: true },
  );
}

const desktopIdentity = resolveDesktopAppIdentity();
const desktopAppName = desktopIdentity.appName;
app.setName(desktopAppName);
if (process.platform === "win32") app.setAppUserModelId(desktopIdentity.bundleId);
const dataDir = resolveDesktopDataDirectory(process.argv, path.join(app.getPath("appData"), desktopAppName));
fs.mkdirSync(path.join(dataDir, "chromium"), { recursive: true, mode: 0o700 });
app.setPath("userData", dataDir);
app.setPath("sessionData", path.join(dataDir, "chromium"));
const desktopLogger = createBufferedDesktopLogger(dataDir);

let window: BrowserWindow | undefined;
let runtime: NodeService<RuntimeReady> | undefined;
let developmentServer: NodeService<string> | undefined;
let development: DevelopmentMode | undefined;
let controlWatcher: fs.FSWatcher | undefined;
let rendererOrigin: string | undefined;
let contentSecurityPolicy: string | undefined;
let managementToken: string | undefined;
let fileConnection: DesktopFileConnection | undefined;
let quitting = false;
let booting = false;
let windowReady = false;
let startupFailure: Error | undefined;
let transition = Promise.resolve();
let recoveryDialog = false;
let requestId = "";
let recovery: RecoveryManager | undefined;
let launchAttempt: Awaited<ReturnType<RecoveryManager["prepareLaunch"]>> | undefined;
let recoveryRequestedFor: string | undefined;
let attachedExternalHost = false;
const uiReady = new DesktopStartupReady();
const closeController = createMainWindowCloseController();
const bootIntentQueue = createDesktopIntentQueue();
const assetsDir = fileURLToPath(new URL("../assets", import.meta.url));
function resolveTrayIcon(badgeActive: boolean) {
  const choice = resolveDesktopTrayIconChoice(assetsDir, process.platform, badgeActive, nativeTheme.shouldUseDarkColors);
  return loadDesktopTrayIcon(choice.iconPath, (file) => nativeImage.createFromPath(file), process.platform, { template: choice.template });
}
const trayController = createDesktopTrayController({
  appName: desktopAppName,
  platform: process.platform,
  createTray: () => new Tray(resolveTrayIcon(false)),
  resolveIcon: resolveTrayIcon,
  buildMenu: (template) => Menu.buildFromTemplate(template),
  onFocusWindow: () => focusWindow(),
  onNewTopic: () => dispatchWindowCommand("new-topic"),
  onOpenSettings: () => dispatchWindowCommand("open-settings"),
  onQuit: () => app.quit(),
  onLog: (message) => log(message),
});
const desktopPreferences = createDesktopPreferencesStore({
  dataDir,
  onChange: (next) => {
    trayController.sync(next.backgroundRunning);
    if (!next.notifications.badge) {
      applyBadge(0);
    }
    if (!next.backgroundRunning && window && !window.isDestroyed() && !window.isVisible()) {
      focusWindow();
    }
    if (window && !window.isDestroyed() && trustedRenderer(window.webContents.mainFrame?.origin)) {
      window.webContents.send(DESKTOP_PREFERENCES_CHANNELS.changed, next);
    }
  },
  onLog: (message) => log(message),
});

const desktopWindowState = createDesktopWindowStateStore({
  dataDir,
  onLog: (message) => log(message),
});

interface RuntimeReady { url: string; token: string; mcpAppSandboxOrigin?: string }

const fileActions = createDesktopFileActions({
  dataDir,
  connection: () => fileConnection,
  openPath: (file) => shell.openPath(file),
  openExternal: (url) => shell.openExternal(url),
  chooseSavePath: async (name) => {
    if (!window || window.isDestroyed()) throw new Error("窗口已关闭。");
    const result = await dialog.showSaveDialog(window, { defaultPath: path.join(app.getPath("downloads"), name) });
    return result.canceled ? undefined : result.filePath;
  },
});

const directoryPicker = createDesktopDirectoryPicker({
  homeDirectory: () => app.getPath("home"),
  chooseDirectory: async (defaultPath) => {
    if (!window || window.isDestroyed()) throw new Error("窗口已关闭。");
    const result = await dialog.showOpenDialog(window, {
      ...(defaultPath ? { defaultPath } : {}),
      properties: ["openDirectory", "createDirectory"],
    });
    return result.canceled ? undefined : result.filePaths[0];
  },
});

const systemPermissions = createDesktopSystemPermissions({
  platform: process.platform,
  microphoneStatus: () => systemPreferences.getMediaAccessStatus("microphone"),
  askForMicrophone: () => systemPreferences.askForMediaAccess("microphone"),
  openExternal: (url) => shell.openExternal(url),
});

function isWindowFocused(): boolean {
  return Boolean(window && !window.isDestroyed() && window.isVisible() && window.isFocused());
}

function applyBadge(count: number): void {
  const effectiveCount = desktopPreferences.get().notifications.badge && !isWindowFocused() && Number.isFinite(count) && count > 0
    ? Math.min(9999, Math.floor(count))
    : 0;
  if (process.platform === "darwin") {
    app.dock?.setBadge(formatDockBadgeText(effectiveCount));
  } else if (typeof app.setBadgeCount === "function") {
    app.setBadgeCount(effectiveCount);
  }
  trayController.setBadge(effectiveCount);
}

function resolveWindowBackgroundColor(shouldUseDarkColors: boolean): "#111111" | "#ffffff" {
  return shouldUseDarkColors ? "#111111" : "#ffffff";
}

function dispatchNotificationOpen(topicId: string): void {
  if (quitting || recoveryDialog) return;
  if (booting || !windowReady) {
    bootIntentQueue.enqueue({ type: "notification-open", topicId });
    return;
  }
  if (!window || window.isDestroyed()) return;
  if (!trustedRenderer(window.webContents.mainFrame?.origin)) return;
  window.webContents.send("kulo:notification-open", { topicId });
}

const activeNotifications = new Set<Notification>();
const desktopNotifications = createDesktopNotifications({
  isSupported: () => Notification.isSupported(),
  isWindowFocused,
  getPreferences: () => desktopPreferences.get().notifications,
  showNotification: (payload, onClick) => {
    const notification = new Notification({
      title: payload.title,
      ...(payload.body ? { body: payload.body } : {}),
      silent: payload.silent,
    });
    activeNotifications.add(notification);
    notification.on("click", () => {
      activeNotifications.delete(notification);
      onClick();
    });
    notification.on("close", () => {
      activeNotifications.delete(notification);
    });
    notification.show();
  },
  onFocusWindow: (topicId) => {
    focusWindow();
    if (topicId) dispatchNotificationOpen(topicId);
  },
});

function configureFileActions(): void {
  const authorize = (event: Parameters<typeof isTrustedFileActionSender>[0]) => {
    if (!isTrustedFileActionSender(event, window, rendererOrigin)) throw new Error("无法从此页面打开文件。");
  };
  ipcMain.handle("kulo:open-file", async (event, assetId: unknown, target: unknown) => {
    authorize(event);
    await fileActions.openFile(assetId, target);
  });
  ipcMain.handle("kulo:save-file", async (event, assetId: unknown) => {
    authorize(event);
    return fileActions.saveFile(assetId);
  });
  ipcMain.handle("kulo:ui-ready", (event) => {
    authorize(event);
    uiReady.acknowledge(event.sender.id, event.senderFrame!.origin);
  });
  ipcMain.handle("kulo:notify", (event, payload: unknown) => {
    authorize(event);
    return desktopNotifications.notify(payload);
  });
  ipcMain.handle("kulo:badge-set", (event, value: unknown) => {
    authorize(event);
    const count = normalizeDesktopBadgeCount(value);
    if (count === null) throw new Error("应用角标参数无效。");
    applyBadge(count);
  });
}

function log(message: string): void {
  desktopLogger.write(message, managementToken);
}

function flushDesktopLogSync(): void {
  try { desktopLogger.flushSync(); } catch { /* ignore log flush failures during exit */ }
}

function writePrivateJson(file: string, value: unknown): void {
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
  atomicReplaceDesktopFileSync(temporary, file);
}

function focusWindow(): void {
  if (!window || window.isDestroyed() || (booting && !windowReady)) return;
  closeController.handleFocusOrActivate();
  if (window.isMinimized()) window.restore();
  desktopWindowState.reveal(window);
  window.focus();
  app.focus({ steal: true });
  applyBadge(0);
}

function dispatchWindowCommand(command: DesktopAppCommand): void {
  if (quitting || recoveryDialog) return;
  if (booting || !windowReady) {
    if (shouldRevealWindowForCommand(command)) {
      bootIntentQueue.enqueue({ type: "command", command });
    }
    return;
  }
  if (!window || window.isDestroyed()) return;
  if (!window.isVisible()) {
    if (!shouldRevealWindowForCommand(command)) return;
    focusWindow();
  }
  if (!trustedRenderer(window.webContents.mainFrame?.origin)) return;
  window.webContents.send("kulo:app-command", command);
}

function flushPendingBootIntent(): void {
  try {
    bootIntentQueue.flush((intent) => {
      if (intent.type === "notification-open") {
        dispatchNotificationOpen(intent.topicId);
      } else {
        dispatchWindowCommand(intent.command);
      }
    });
  } catch (error) {
    bootIntentQueue.clear();
    log(`执行启动期桌面操作失败：${error instanceof Error ? error.message : "未知错误"}`);
  }
}

async function openExternal(value: string): Promise<void> {
  const target = externalHttpUrl(value, managementToken);
  if (!target) return;
  try { await shell.openExternal(target); }
  catch { dialog.showErrorBox("无法打开链接", "请检查系统默认浏览器。"); }
}

function trustedRenderer(origin: string | undefined): boolean {
  if (!origin || !rendererOrigin) return false;
  try { return new URL(origin).origin === rendererOrigin; }
  catch { return false; }
}

function configureSession(): void {
  const browserSession = session.fromPartition(desktopIdentity.sessionPartition);
  browserSession.webRequest.onHeadersReceived((details, callback) => {
    const responseHeaders = { ...details.responseHeaders };
    if (contentSecurityPolicy && details.webContentsId === window?.webContents.id && trustedRenderer(details.url) && details.resourceType === "mainFrame") {
      responseHeaders["Content-Security-Policy"] = [contentSecurityPolicy];
      responseHeaders["Referrer-Policy"] = ["no-referrer"];
    }
    callback({ responseHeaders });
  });
  // Keep the private management credential out of renderer URLs, browser history and link referrers.
  browserSession.webRequest.onBeforeSendHeaders((details, callback) => {
    const requestHeaders = { ...details.requestHeaders };
    if (managementToken && shouldAuthorizeDesktopRequest(details, rendererOrigin, window?.webContents.id, window?.webContents.mainFrame)) {
      requestHeaders.Authorization = `Bearer ${managementToken}`;
    }
    callback({ requestHeaders });
  });
  browserSession.setPermissionCheckHandler((contents, permission, origin, details) => {
    if (contents !== window?.webContents || !trustedRenderer(origin) || !details.isMainFrame) return false;
    if (permission === "media") {
      if (details.mediaType !== "audio") return false;
      if (process.platform === "darwin" || process.platform === "win32") {
        return systemPreferences.getMediaAccessStatus("microphone") !== "denied";
      }
      return true;
    }
    return permission === "fullscreen" || permission === "clipboard-sanitized-write";
  });
  browserSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    if (contents !== window?.webContents || !trustedRenderer(details.requestingUrl) || !details.isMainFrame) { callback(false); return; }
    if (permission === "media") {
      const types = "mediaTypes" in details ? details.mediaTypes : undefined;
      if (!types?.length || types.some((type) => type !== "audio")) { callback(false); return; }
      if (process.platform === "darwin") {
        void systemPreferences.askForMediaAccess("microphone").then(callback).catch(() => callback(false));
      } else if (process.platform === "win32") {
        callback(systemPreferences.getMediaAccessStatus("microphone") !== "denied");
      } else {
        callback(true);
      }
      return;
    }
    callback(permission === "fullscreen" || permission === "clipboard-sanitized-write");
  });
}

function createWindow(): BrowserWindow {
  if (window && !window.isDestroyed()) return window;
  const launch = desktopWindowState.resolveLaunchOptions(screen.getAllDisplays(), screen.getPrimaryDisplay());
  const windowIcon = resolveWindowIconPath(assetsDir, process.platform);
  const created = new BrowserWindow({
    title: desktopAppName,
    ...(windowIcon ? { icon: windowIcon } : {}),
    ...desktopWindowChrome(process.platform),
    ...(launch.x !== undefined && launch.y !== undefined ? { x: launch.x, y: launch.y } : {}),
    width: launch.width,
    height: launch.height,
    minWidth: launch.minWidth,
    minHeight: launch.minHeight,
    show: false,
    backgroundColor: resolveWindowBackgroundColor(nativeTheme.shouldUseDarkColors),
    webPreferences: {
      partition: desktopIdentity.sessionPartition,
      contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true,
      preload: fileURLToPath(new URL("./preload.cjs", import.meta.url)),
    },
  });
  window = created;
  desktopWindowState.attach(created, launch);
  configureDesktopUiFailureHandler({
    contents: created.webContents, rendererOrigin: () => rendererOrigin,
    isBooting: () => booting, isQuitting: () => quitting,
    failStartup: (error) => { startupFailure = error; bootIntentQueue.clear(); uiReady.cancel(error); },
    recover, checkFailed: () => log("界面状态检查未完成。"),
  });
  created.webContents.setWindowOpenHandler(({ url }) => { void openExternal(url); return { action: "deny" }; });
  created.webContents.on("will-navigate", (event, url) => {
    if (!trustedRenderer(url)) { event.preventDefault(); void openExternal(url); }
  });
  created.webContents.on("will-attach-webview", (event) => event.preventDefault());
  let contextMenuRequestId = 0;
  created.webContents.on("context-menu", (_event, params) => {
    if (created.isDestroyed() || !trustedRenderer(created.webContents.mainFrame?.origin)) return;
    const requestToken = ++contextMenuRequestId;
    const copyLinkUrl = params.linkURL ? externalHttpUrl(params.linkURL, managementToken) : undefined;
    const popupMenu = (hasClipboardContent: boolean) => {
      if (requestToken !== contextMenuRequestId || created.isDestroyed() || !trustedRenderer(created.webContents.mainFrame?.origin)) return;
      const template = createDesktopContextMenuTemplate(params, {
        hasClipboardContent,
        copyLinkUrl,
        onPaste: () => { if (!created.isDestroyed()) created.webContents.paste(); },
        onReplaceMisspelling: (suggestion) => { if (!created.isDestroyed()) created.webContents.replaceMisspelling(suggestion); },
        onCopyLink: (url) => {
          void clipboard.writeText(url).catch((error: unknown) => {
            log(`复制链接失败：${error instanceof Error ? error.message : "未知错误"}`);
          });
        },
      });
      if (template.length > 0) Menu.buildFromTemplate(template).popup({ window: created });
    };
    if (params.isEditable && !params.editFlags.canPaste) {
      void clipboard.read().then(
        (items) => popupMenu(items.some((item) => item.types.length > 0)),
        (error: unknown) => {
          log(`读取剪贴板状态失败：${error instanceof Error ? error.message : "未知错误"}`);
          popupMenu(false);
        },
      );
      return;
    }
    popupMenu(false);
  });
  created.webContents.on("did-start-navigation", (details) => {
    if (details.isMainFrame && !details.isSameDocument) closeController.clearPendingReload();
  });
  created.webContents.on("will-prevent-unload", (event) => {
    const keepRunningInBackground = desktopPreferences.get().backgroundRunning;
    closeController.handleWillPreventUnload(
      event,
      quitting,
      () => dialog.showMessageBoxSync(created, {
        type: "question",
        buttons: ["重新加载", "取消"],
        defaultId: 1,
        cancelId: 1,
        title: desktopAppName,
        message: "重新加载将丢失未保存的修改",
        detail: "当前设置存在尚未保存的草稿。是否放弃修改并重新加载界面？",
      }) === 0,
      keepRunningInBackground,
      () => dialog.showMessageBoxSync(created, {
        type: "question",
        buttons: ["放弃并退出", "取消"],
        defaultId: 1,
        cancelId: 1,
        title: desktopAppName,
        message: "关闭窗口将丢失未保存的修改",
        detail: "当前设置存在尚未保存的草稿。是否放弃修改并退出 Kulo？",
      }) === 0,
    );
  });
  created.on("focus", () => applyBadge(0));
  created.on("close", (event) => closeController.handleClose(event, created, quitting, desktopPreferences.get().backgroundRunning));
  created.on("leave-full-screen", () => closeController.handleLeaveFullScreen(created, quitting));
  created.on("closed", () => {
    closeController.clearPendingReload();
    if (window === created) {
      window = undefined;
      windowReady = false;
    }
  });
  created.webContents.on("render-process-gone", (_event, details) => {
    log(`界面进程退出：${details.reason}`);
    if (!quitting) void recover("界面进程已退出，请重新打开窗口。");
  });
  return created;
}

function updateMenu(): void {
  Menu.setApplicationMenu(Menu.buildFromTemplate(createDesktopMenuTemplate({
    appName: desktopAppName,
    platform: process.platform,
    showUseInstalled: Boolean(app.isPackaged && development),
    onFocusWindow: focusWindow,
    onOpenDataDir: () => { void shell.openPath(dataDir); },
    onOpenLog: () => { flushDesktopLogSync(); void shell.openPath(path.join(dataDir, "desktop.log")); },
    onRestartServices: () => requestStart(development),
    onUseInstalled: () => requestStart(undefined),
    onCopyRepair: () => { void copyRepairInstructions(); },
    onReload: (focusedWindow) => {
      if (window && !window.isDestroyed() && (!focusedWindow || focusedWindow === window)) {
        closeController.requestReload(window);
      } else {
        focusedWindow?.webContents?.reload();
      }
    },
    onCommand: dispatchWindowCommand,
  })));
}

async function copyRepairInstructions(): Promise<void> {
  let instructions = `Kulo 数据目录：${dataDir}`;
  try { instructions = await (recovery ?? new RecoveryManager(dataDir)).repairInstructions(); }
  catch { instructions += "\n恢复索引无法读取，请使用独立入口检查。"; }
  const launcher = app.isPackaged ? resolvePackagedRescuePath(process.resourcesPath, process.platform) : undefined;
  clipboard.writeText(`${instructions}${launcher ? `\n独立救援入口：${launcher}` : ""}`);
}

async function stopServices(releaseLease = true): Promise<void> {
  uiReady.cancel();
  rendererOrigin = undefined;
  windowReady = false;
  attachedExternalHost = false;
  const vite = developmentServer;
  const hub = runtime;
  developmentServer = undefined;
  runtime = undefined;
  fileConnection = undefined;
  const results = await Promise.allSettled([vite?.close(), hub?.close()]);
  const failed = results.find((result) => result.status === "rejected");
  if (failed?.status === "rejected") throw failed.reason;
  if (releaseLease && launchAttempt && recovery) {
    await recovery.markStopped(launchAttempt.attemptId);
    launchAttempt = undefined;
  }
}

function watchDevelopmentControl(mode: DevelopmentMode): void {
  const file = path.join(mode.controlDir, "request.json");
  const consume = () => {
    if (quitting || !fs.existsSync(file)) return;
    try {
      const value = JSON.parse(fs.readFileSync(file, "utf8")) as { id?: unknown; action?: unknown };
      if (typeof value.id !== "string" || value.id === requestId) return;
      requestId = value.id;
      if (value.action === "reload") requestStart(mode);
      else if (value.action === "quit") app.quit();
    } catch (error) { log(`开发控制请求失败：${error instanceof Error ? error.message : "无效请求"}`); }
  };
  controlWatcher = fs.watch(mode.controlDir, (_event, filename) => {
    if (filename === "request.json") consume();
  });
  consume();
}

async function startServices(mode: DevelopmentMode | undefined): Promise<void> {
  booting = true;
  startupFailure = undefined;
  if (development?.controlDir !== mode?.controlDir) {
    controlWatcher?.close();
    controlWatcher = undefined;
    if (mode) watchDevelopmentControl(mode);
  }
  development = mode;
  await stopServices();
  if (quitting) return;
  const appDir = app.getAppPath();
  if (!mode) {
    const attached = await tryAttachExternalHostRuntime(dataDir);
    if (attached) {
      if (quitting) return;
      attachedExternalHost = true;
      managementToken = attached.token;
      fileConnection = attached;
      rendererOrigin = attached.url;
      const precreated = createWindow();
      precreated.webContents.setBackgroundThrottling(true);
      const [fetchedHtml, attachedSandboxOrigin] = await Promise.all([
        fetch(`${attached.url}/`, { headers: { Authorization: `Bearer ${attached.token}` }, signal: AbortSignal.timeout(5_000) })
          .then((res) => (res.ok ? res.text() : ""))
          .catch(() => ""),
        fetch(`${attached.url}/api/mcp-apps/config`, { headers: { Authorization: `Bearer ${attached.token}` }, signal: AbortSignal.timeout(2_000) })
          .then(async (res) => (res.ok ? localHttpOrigin((await res.json() as { sandboxOrigin?: unknown }).sandboxOrigin) : undefined))
          .catch(() => undefined),
      ]);
      if (quitting) return;
      let html = fetchedHtml;
      if (!html) {
        const fallbackHtml = path.join(appDir, "web/dist/index.html");
        if (fs.existsSync(fallbackHtml)) html = fs.readFileSync(fallbackHtml, "utf8");
      }
      contentSecurityPolicy = desktopContentSecurityPolicy(html, attached.url, false, { mcpAppSandboxOrigin: attachedSandboxOrigin });
      const created = createWindow();
      created.webContents.setBackgroundThrottling(true);
      const rendererReady = uiReady.wait(created.webContents.id, attached.url);
      try { await Promise.all([created.loadURL(attached.url), rendererReady]); }
      catch (error) { uiReady.cancel(error instanceof Error ? error : new Error("界面启动失败。")); throw error; }
      if (quitting) return;
      if (startupFailure) throw startupFailure;
      created.setTitle(desktopAppName);
      windowReady = true;
      focusWindow();
      updateMenu();
      const status = { pid: process.pid, mode: "attached", hubOrigin: attached.url, rendererOrigin: attached.url };
      writePrivateJson(path.join(dataDir, "desktop-status.json"), status);
      booting = false;
      flushPendingBootIntent();
      log(`${desktopAppName} 已附着到外部主机服务（${attached.url}）。`);
      return;
    }
  }
  const nodePath = app.isPackaged ? resolvePackagedNodePath(process.resourcesPath, process.platform) : process.env.KULO_DESKTOP_NODE_PATH;
  if (!nodePath || !path.isAbsolute(nodePath)) throw new Error("未找到 Kulo 自带的 Node 运行环境。");
  fs.accessSync(nodePath, process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK);
  if (app.isPackaged && !mode) {
    const manifest = readReleaseIdentity(appDir);
    await preparePackagedStateStorageIfNeeded(nodePath, appDir, manifest);
    if (!recovery) {
      const manager = new RecoveryManager(dataDir, {
        shellVersion: app.getVersion(), nodeMajor: manifest.nodeMajor, protocolVersion: 1, dataVersion: DESKTOP_STATE_DATA_VERSION,
      });
      await manager.initializeBaseline(appDir, manifest);
      recovery = manager;
    }
  }
  launchAttempt = app.isPackaged && !mode && recovery ? await recovery.prepareLaunch() : undefined;
  const selectedRoot = launchAttempt?.root ?? appDir;
  const webDir = mode ? path.join(mode.root, "packages/web/dist") : path.join(selectedRoot, launchAttempt?.manifest.webDir ?? "web/dist");
  const entry = mode ? path.join(mode.root, "packages/desktop/dist/runtime.js") : path.join(selectedRoot, launchAttempt?.manifest.runtimeEntry ?? "dist/runtime.js");
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const env = buildRuntimeEnvironment(process.env, {
    dataDir, webDir,
    ...(!mode ? { appRoot: selectedRoot, trustedRoot: appDir, shellVersion: app.getVersion() } : {}),
  });
  const service = startNodeService<RuntimeReady>({
    nodePath, entry, cwd: dataDir, env,
    validateReady: (message) => {
      if (!message || typeof message !== "object") return;
      const value = message as { type?: unknown; url?: unknown; token?: unknown; mcpAppSandboxOrigin?: unknown };
      const url = localHttpOrigin(value.url);
      const sandbox = localHttpOrigin(value.mcpAppSandboxOrigin);
      if (value.type === "ready" && url && typeof value.token === "string" && /^[a-f0-9]{64}$/.test(value.token)) {
        return { url, token: value.token, ...(sandbox && sandbox !== url ? { mcpAppSandboxOrigin: sandbox } : {}) };
      }
    },
    onOutput: (text) => log(text.trimEnd()),
    onExit: (code, signal) => {
      log(`Hub 进程退出：${code ?? signal}`);
      if (!quitting && !booting && runtime === service) void recover("后台服务已退出。");
    },
  });
  runtime = service;
  // Pre-create hidden BrowserWindow concurrently with service.ready; loadURL runs only after auth/CSP are set.
  const precreated = createWindow();
  precreated.webContents.setBackgroundThrottling(!mode);
  if (launchAttempt && recovery && service.child.pid) await recovery.trackProcess(launchAttempt.attemptId, service.child.pid);
  const ready = await service.ready;
  if (quitting) return;
  managementToken = ready.token;
  fileConnection = ready;
  let uiOrigin = ready.url;
  if (mode) {
    const server = startNodeService<string>({
      nodePath, entry: path.join(mode.root, "packages/desktop/scripts/dev-server.mjs"), cwd: dataDir,
      env: { ...env, KULO_DESKTOP_DEV_ROOT: mode.root, KULO_DESKTOP_HUB_URL: ready.url },
      validateReady: (message) => {
        if (!message || typeof message !== "object" || (message as { type?: unknown }).type !== "ready") return;
        return localHttpOrigin((message as { url?: unknown }).url);
      },
      onOutput: (text) => log(text.trimEnd()),
      onExit: () => { if (!quitting && !booting && developmentServer === server) void recover("开发服务器已退出。"); },
    });
    developmentServer = server;
    uiOrigin = await server.ready;
    if (quitting) return;
  }
  rendererOrigin = uiOrigin;
  contentSecurityPolicy = desktopContentSecurityPolicy(
    fs.readFileSync(path.join(webDir, "index.html"), "utf8"),
    uiOrigin,
    Boolean(mode),
    { mcpAppSandboxOrigin: ready.mcpAppSandboxOrigin },
  );
  const created = createWindow();
  created.webContents.setBackgroundThrottling(!mode);
  const rendererReady = uiReady.wait(created.webContents.id, uiOrigin);
  try { await Promise.all([created.loadURL(uiOrigin), rendererReady]); }
  catch (error) { uiReady.cancel(error instanceof Error ? error : new Error("界面启动失败。")); throw error; }
  if (quitting) return;
  if (startupFailure) throw startupFailure;
  if (service.child.exitCode !== null || service.child.signalCode !== null) throw new Error("后台服务在界面就绪前退出。");
  if (launchAttempt && recovery) await recovery.markReady(launchAttempt.attemptId);
  if (startupFailure) throw startupFailure;
  created.setTitle(mode ? `${desktopAppName} · 开发模式` : desktopAppName);
  windowReady = true;
  focusWindow();
  updateMenu();
  const status = { pid: process.pid, mode: mode ? "development" : "installed", hubOrigin: ready.url, rendererOrigin: uiOrigin,
    ...(launchAttempt ? { compositionId: launchAttempt.releaseId } : {}) };
  writePrivateJson(path.join(dataDir, "desktop-status.json"), status);
  if (mode) writePrivateJson(path.join(mode.controlDir, "ready.json"), status);
  booting = false;
  flushPendingBootIntent();
  log(`${desktopAppName} 已启动（${status.mode}）。`);
}

async function recover(message: string): Promise<void> {
  if (recoveryDialog || quitting) return;
  if (recovery && launchAttempt && !development) {
    if (recoveryRequestedFor === launchAttempt.attemptId) return;
    recoveryRequestedFor = launchAttempt.attemptId;
    requestStart(undefined, { attemptId: launchAttempt.attemptId, error: new Error(message) });
    return;
  }
  await showRecoveryDialog();
}

async function showRecoveryDialog(): Promise<void> {
  if (recoveryDialog || quitting) return;
  recoveryDialog = true;
  bootIntentQueue.clear();
  const result = await dialog.showMessageBox({ type: "error", title: desktopAppName, message: "Kulo 暂时无法启动。",
    buttons: ["重试修复", "复制修复信息", "退出"], defaultId: 0, cancelId: 2 });
  recoveryDialog = false;
  if (result.response === 0) requestStart(development);
  else if (result.response === 1) { await copyRepairInstructions(); app.quit(); }
  else app.quit();
}

async function recordFailedAttempt(error: unknown): Promise<boolean> {
  const failedAttempt = launchAttempt;
  await stopServices(false);
  if (!failedAttempt || !recovery) return false;
  const fallback = await recovery.markFailed(failedAttempt.attemptId, error);
  launchAttempt = undefined;
  return fallback !== null;
}

function requestStart(mode: DevelopmentMode | undefined, failure?: { attemptId: string; error: Error }): void {
  transition = transition.then(async () => {
    if (quitting) return;
    try {
      if (failure && launchAttempt?.attemptId !== failure.attemptId) return;
      if (failure && !await recordFailedAttempt(failure.error)) throw failure.error;
      for (let attempt = 0; attempt < 3; attempt++) {
        try { await startServices(mode); return; }
        catch (error) {
          booting = false;
          bootIntentQueue.clear();
          if (mode || !await recordFailedAttempt(error) || attempt === 2) throw error;
        }
      }
    }
    catch (error) {
      booting = false;
      bootIntentQueue.clear();
      await stopServices().catch((cause: unknown) => log(cause instanceof Error ? cause.message : "后台关闭失败。"));
      const message = error instanceof Error ? error.message : "Kulo 启动失败。";
      log(message);
      flushDesktopLogSync();
      if (!quitting) await showRecoveryDialog();
    } finally {
      if (failure && recoveryRequestedFor === failure.attemptId) recoveryRequestedFor = undefined;
    }
  });
}

const lock = app.requestSingleInstanceLock();
if (!lock) {
  app.quit();
} else if (process.argv.includes("--kulo-quit")) {
  app.quit();
} else {
  writePrivateJson(path.join(dataDir, "desktop-status.json"), { pid: process.pid, mode: "starting" });
  app.on("second-instance", (_event, args) => {
    if (args.includes("--kulo-quit")) { app.quit(); return; }
    try {
      const mode = parseDevelopmentMode(args);
      if (mode) requestStart(mode);
      else focusWindow();
    } catch (error) { dialog.showErrorBox("无法进入开发模式", error instanceof Error ? error.message : "无效开发配置。"); }
  });
  app.on("activate", () => focusWindow());
  app.on("window-all-closed", () => {
    if (quitting || booting || recoveryDialog) return;
    if (!desktopPreferences.get().backgroundRunning) app.quit();
  });
  app.on("before-quit", (event) => {
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    bootIntentQueue.clear();
    desktopWindowState.flush();
    desktopWindowState.detach();
    desktopNotifications.dispose();
    applyBadge(0);
    trayController.dispose();
    controlWatcher?.close();
    controlWatcher = undefined;
    void Promise.all([stopServices(), fileActions.close()]).then(async () => {
      fs.rmSync(path.join(dataDir, "desktop-status.json"), { force: true });
      await desktopLogger.flush().catch(() => {});
      flushDesktopLogSync();
      app.exit(0);
    }).catch((error: unknown) => {
      log(error instanceof Error ? error.message : "后台关闭失败。");
      flushDesktopLogSync();
      app.exit(1);
    });
  });
  process.once("exit", flushDesktopLogSync);
  process.once("SIGINT", () => app.quit());
  process.once("SIGTERM", () => app.quit());
  void app.whenReady().then(() => {
    configureSession();
    configureFileActions();
    configureDesktopDirectoryPickerHandlers({ ipc: ipcMain, picker: directoryPicker, owner: () => window, rendererOrigin: () => rendererOrigin });
    configureDesktopPreferenceHandlers({ ipc: ipcMain, preferences: desktopPreferences, owner: () => window, rendererOrigin: () => rendererOrigin });
    configureDesktopSystemPermissionHandlers({ ipc: ipcMain, permissions: systemPermissions, owner: () => window, rendererOrigin: () => rendererOrigin });
    trayController.sync(desktopPreferences.get().backgroundRunning);
    nativeTheme.on("updated", () => {
      trayController.refreshTheme();
      if (window && !window.isDestroyed()) {
        window.setBackgroundColor(resolveWindowBackgroundColor(nativeTheme.shouldUseDarkColors));
      }
    });
    powerMonitor.on("resume", () => {
      if (quitting || attachedExternalHost || !runtime?.child.connected) return;
      runtime.child.send({ type: "system-resume" }, () => {});
    });
    app.setAboutPanelOptions({ applicationName: desktopAppName, applicationVersion: app.getVersion(), copyright: "Kulo" });
    updateMenu();
    requestStart(parseDevelopmentMode(process.argv));
  }).catch((error: unknown) => {
    bootIntentQueue.clear();
    log(error instanceof Error ? error.message : "无法初始化桌面客户端。");
    flushDesktopLogSync();
    void showRecoveryDialog();
  });
}
