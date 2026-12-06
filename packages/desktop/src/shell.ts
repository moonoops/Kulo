import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import {
  app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage,
  nativeTheme, Notification, powerMonitor, screen, session, shell, systemPreferences, Tray,
} from "electron";
import { RecoveryManager, readReleaseIdentity, verifyReleaseIdentity } from "@kulo/recovery";
import { buildRuntimeEnvironment } from "./runtime-config.js";
import { startNodeService, type NodeService } from "./child-service.js";
import * as cfg from "./desktop-config.js";
import { registerTrustedIpc, writeSecureFileSync } from "./desktop-fs.js";
import {
  createDesktopContextMenuTemplate, createDesktopMenuTemplate, createMainWindowCloseController,
  desktopShellText, shouldRevealWindowForCommand, type DesktopAppCommand, type DesktopShellTextKey,
} from "./desktop-menu.js";
import { configureDesktopDirectoryPickerHandlers, createDesktopDirectoryPicker } from "./directory-picker.js";
import { configureDesktopPreferenceHandlers, createDesktopPreferencesStore, DESKTOP_PREFERENCES_CHANNELS } from "./desktop-preferences.js";
import { createDesktopTrayController, loadDesktopTrayIcon } from "./desktop-tray.js";
import { createDesktopFileActions, type DesktopFileConnection } from "./file-actions.js";
import { createDesktopNotifications, formatDockBadgeText, normalizeDesktopBadgeCount } from "./notifications.js";
import { configureDesktopSystemPermissionHandlers, createDesktopSystemPermissions } from "./system-permissions.js";
import { createDesktopIntentQueue, DesktopStartupReady, tryAttachExternalHostRuntime } from "./shell-lifecycle.js";
import { configureDesktopUiFailureHandler } from "./ui-failure.js";
import { createBufferedDesktopLogger } from "./desktop-log.js";
import { createDesktopWindowStateStore } from "./window-state.js";

const execFileAsync = promisify(execFile);
const STATE_DATA_VERSION = 3;
interface RuntimeReady { url: string; token: string; mcpAppSandboxOrigin?: string }
interface ShellState {
  runtime?: NodeService<RuntimeReady>; devServer?: NodeService<string>; dev?: cfg.DevelopmentMode; watcher?: fs.FSWatcher;
  origin?: string; csp?: string; token?: string; conn?: DesktopFileConnection; failure?: Error;
  recovery?: RecoveryManager; attempt?: Awaited<ReturnType<RecoveryManager["prepareLaunch"]>>; recoveryFor?: string;
  requestId: string; transition: Promise<void>;
  quitting: boolean; booting: boolean; ready: boolean; dialog: boolean; attached: boolean;
}

const identity = cfg.resolveDesktopAppIdentity(), appName = identity.appName;
app.setName(appName);
if (process.platform === "win32") app.setAppUserModelId(identity.bundleId);
const dataDir = cfg.resolveDesktopDataDirectory(process.argv, path.join(app.getPath("appData"), appName));
fs.mkdirSync(path.join(dataDir, "chromium"), { recursive: true, mode: 0o700 });
app.setPath("userData", dataDir);
app.setPath("sessionData", path.join(dataDir, "chromium"));
const logger = createBufferedDesktopLogger(dataDir);

let window: BrowserWindow | undefined;
const st: ShellState = { requestId: "", transition: Promise.resolve(), quitting: false, booting: false, ready: false, dialog: false, attached: false };
const uiReady = new DesktopStartupReady(), closeController = createMainWindowCloseController(), bootIntentQueue = createDesktopIntentQueue();
const assetsDir = fileURLToPath(new URL("../assets", import.meta.url));
const errMsg = (e: unknown, fb = "未知错误") => (e instanceof Error ? e.message : fb);
const log = (msg: string) => logger.write(msg, st.token);
const flushLogSync = () => { try { logger.flushSync(); } catch { /* ignore */ } };
const writeStatus = (file: string, v: unknown) => writeSecureFileSync(file, JSON.stringify(v), { prefix: "desktop-status" });
const liveWin = () => (window && !window.isDestroyed() ? window : undefined);
const requireWin = () => { const w = liveWin(); if (!w) throw new Error("窗口已关闭。"); return w; };
const isFocused = () => Boolean(liveWin()?.isVisible() && liveWin()?.isFocused());
const resolveWindowBackgroundColor = (dark: boolean): "#111111" | "#ffffff" => (dark ? "#111111" : "#ffffff");
const locale = () => prefs.get().locale;
const t = (k: DesktopShellTextKey) => desktopShellText(k, locale());

function trustedOrigin(origin: string | undefined): boolean {
  if (!origin || !st.origin) return false;
  try { return new URL(origin).origin === st.origin; } catch { return false; }
}
const sendToRenderer = (ch: string, payload: unknown) => {
  const w = liveWin();
  if (w && trustedOrigin(w.webContents.mainFrame?.origin)) w.webContents.send(ch, payload);
};
function resolveTrayIcon(badgeActive: boolean) {
  const c = cfg.resolveDesktopTrayIconChoice(assetsDir, process.platform, badgeActive, nativeTheme.shouldUseDarkColors);
  return loadDesktopTrayIcon(c.iconPath, (f) => nativeImage.createFromPath(f), process.platform, { template: c.template });
}

const trayController = createDesktopTrayController({
  appName, platform: process.platform, getLocale: locale,
  createTray: () => new Tray(resolveTrayIcon(false)), resolveIcon: resolveTrayIcon,
  buildMenu: (tpl) => Menu.buildFromTemplate(tpl), onFocusWindow: () => focusWindow(),
  onNewTopic: () => dispatchCommand("new-topic"), onOpenSettings: () => dispatchCommand("open-settings"),
  onQuit: () => app.quit(), onLog: log,
});
const prefs = createDesktopPreferencesStore({
  dataDir, onLog: log,
  onChange: (next) => {
    trayController.sync(next.backgroundRunning); updateMenu();
    if (!next.notifications.badge) applyBadge(0);
    const w = liveWin();
    if (!next.backgroundRunning && w && !w.isVisible()) focusWindow();
    sendToRenderer(DESKTOP_PREFERENCES_CHANNELS.changed, next);
  },
});
const windowState = createDesktopWindowStateStore({ dataDir, onLog: log });
const fileActions = createDesktopFileActions({
  dataDir, connection: () => st.conn, openPath: (f) => shell.openPath(f), openExternal: (u) => shell.openExternal(u),
  chooseSavePath: async (name) => {
    const r = await dialog.showSaveDialog(requireWin(), { defaultPath: path.join(app.getPath("downloads"), name) });
    return r.canceled ? undefined : r.filePath;
  },
});
const directoryPicker = createDesktopDirectoryPicker({
  homeDirectory: () => app.getPath("home"),
  chooseDirectory: async (defaultPath) => {
    const r = await dialog.showOpenDialog(requireWin(), { ...(defaultPath ? { defaultPath } : {}), properties: ["openDirectory", "createDirectory"] });
    return r.canceled ? undefined : r.filePaths[0];
  },
});
const systemPermissions = createDesktopSystemPermissions({
  platform: process.platform, microphoneStatus: () => systemPreferences.getMediaAccessStatus("microphone"),
  askForMicrophone: () => systemPreferences.askForMediaAccess("microphone"), openExternal: (u) => shell.openExternal(u),
});

function applyBadge(count: number): void {
  const effective = prefs.get().notifications.badge && !isFocused() ? (normalizeDesktopBadgeCount(count) ?? 0) : 0;
  if (process.platform === "darwin") app.dock?.setBadge(formatDockBadgeText(effective));
  else if (typeof app.setBadgeCount === "function") app.setBadgeCount(effective);
  trayController.setBadge(effective);
}

const activeNotifs = new Set<Notification>();
const notifications = createDesktopNotifications({
  isSupported: () => Notification.isSupported(), isWindowFocused: isFocused, getPreferences: () => prefs.get().notifications,
  showNotification: (p, onClick) => {
    const n = new Notification({ title: p.title, ...(p.body ? { body: p.body } : {}), silent: p.silent });
    activeNotifs.add(n);
    n.on("click", () => { activeNotifs.delete(n); onClick(); });
    n.on("close", () => { activeNotifs.delete(n); });
    n.show();
  },
  onFocusWindow: (topicId) => { focusWindow(); if (topicId) dispatchNotificationOpen(topicId); },
});

function focusWindow(): void {
  const w = liveWin();
  if (!w || (st.booting && !st.ready)) return;
  closeController.handleFocusOrActivate();
  if (w.isMinimized()) w.restore();
  windowState.reveal(w); w.focus(); app.focus({ steal: true }); applyBadge(0);
}

function dispatchNotificationOpen(topicId: string): void {
  if (st.quitting || st.dialog) return;
  if (st.booting || !st.ready) { bootIntentQueue.enqueue({ type: "notification-open", topicId }); return; }
  sendToRenderer("kulo:notification-open", { topicId });
}

function dispatchCommand(command: DesktopAppCommand): void {
  if (st.quitting || st.dialog) return;
  if (st.booting || !st.ready) { if (shouldRevealWindowForCommand(command)) bootIntentQueue.enqueue({ type: "command", command }); return; }
  const w = liveWin();
  if (!w) return;
  if (!w.isVisible()) { if (!shouldRevealWindowForCommand(command)) return; focusWindow(); }
  sendToRenderer("kulo:app-command", command);
}

function flushPendingBootIntent(): void {
  try {
    bootIntentQueue.flush((i) => i.type === "notification-open" ? dispatchNotificationOpen(i.topicId) : dispatchCommand(i.command));
  } catch (e) { bootIntentQueue.clear(); log(`执行启动期桌面操作失败：${errMsg(e)}`); }
}

async function openExternal(value: string): Promise<void> {
  const target = cfg.externalHttpUrl(value, st.token);
  if (!target) return;
  try { await shell.openExternal(target); } catch { dialog.showErrorBox("无法打开链接", "请检查系统默认浏览器。"); }
}

function configureSession(): void {
  const ses = session.fromPartition(identity.sessionPartition);
  const isMain = (wc: unknown, origin: string | undefined, main: boolean) => wc === window?.webContents && trustedOrigin(origin) && main;
  const allowSimple = (p: string) => p === "fullscreen" || p === "clipboard-sanitized-write";
  const micOk = () => (process.platform === "darwin" || process.platform === "win32" ? systemPreferences.getMediaAccessStatus("microphone") !== "denied" : true);
  ses.webRequest.onHeadersReceived((d, cb) => {
    const responseHeaders = { ...d.responseHeaders };
    if (st.csp && d.webContentsId === window?.webContents.id && trustedOrigin(d.url) && d.resourceType === "mainFrame") {
      responseHeaders["Content-Security-Policy"] = [st.csp];
      responseHeaders["Referrer-Policy"] = ["no-referrer"];
    }
    cb({ responseHeaders });
  });
  ses.webRequest.onBeforeSendHeaders((d, cb) => {
    const requestHeaders = { ...d.requestHeaders };
    if (st.token && cfg.shouldAuthorizeDesktopRequest(d, st.origin, window?.webContents.id, window?.webContents.mainFrame)) {
      requestHeaders.Authorization = `Bearer ${st.token}`;
    }
    cb({ requestHeaders });
  });
  ses.setPermissionCheckHandler((wc, perm, origin, d) =>
    isMain(wc, origin, d.isMainFrame) && (perm === "media" ? d.mediaType === "audio" && micOk() : allowSimple(perm)));
  ses.setPermissionRequestHandler((wc, perm, cb, d) => {
    if (!isMain(wc, d.requestingUrl, d.isMainFrame)) { cb(false); return; }
    if (perm !== "media") { cb(allowSimple(perm)); return; }
    const types = "mediaTypes" in d ? d.mediaTypes : undefined;
    if (!types?.length || types.some((x) => x !== "audio")) { cb(false); return; }
    if (process.platform === "darwin") void systemPreferences.askForMediaAccess("microphone").then(cb).catch(() => cb(false));
    else cb(micOk());
  });
}

function createWindow(): BrowserWindow {
  const existing = liveWin();
  if (existing) return existing;
  const launch = windowState.resolveLaunchOptions(screen.getAllDisplays(), screen.getPrimaryDisplay());
  const icon = cfg.resolveWindowIconPath(assetsDir, process.platform);
  const created = new BrowserWindow({
    title: appName, ...(icon ? { icon } : {}), ...cfg.desktopWindowChrome(process.platform),
    ...(launch.x !== undefined && launch.y !== undefined ? { x: launch.x, y: launch.y } : {}),
    width: launch.width, height: launch.height, minWidth: launch.minWidth, minHeight: launch.minHeight, show: false,
    backgroundColor: resolveWindowBackgroundColor(nativeTheme.shouldUseDarkColors),
    webPreferences: {
      partition: identity.sessionPartition, contextIsolation: true, nodeIntegration: false, sandbox: true,
      webSecurity: true, preload: fileURLToPath(new URL("./preload.cjs", import.meta.url)),
    },
  });
  window = created;
  windowState.attach(created, launch);
  const wc = created.webContents;
  configureDesktopUiFailureHandler({
    contents: wc, rendererOrigin: () => st.origin, isBooting: () => st.booting, isQuitting: () => st.quitting,
    failStartup: (e) => { st.failure = e; bootIntentQueue.clear(); uiReady.cancel(e); },
    recover, checkFailed: () => log("界面状态检查未完成。"),
  });
  wc.setWindowOpenHandler(({ url }) => { void openExternal(url); return { action: "deny" }; });
  wc.on("will-navigate", (e, url) => { if (!trustedOrigin(url)) { e.preventDefault(); void openExternal(url); } });
  wc.on("will-attach-webview", (e) => e.preventDefault());
  let ctxSeq = 0;
  wc.on("context-menu", (_e, params) => {
    if (created.isDestroyed() || !trustedOrigin(wc.mainFrame?.origin)) return;
    const seq = ++ctxSeq, copyLinkUrl = params.linkURL ? cfg.externalHttpUrl(params.linkURL, st.token) : undefined;
    const popup = (hasClipboardContent: boolean) => {
      if (seq !== ctxSeq || created.isDestroyed() || !trustedOrigin(wc.mainFrame?.origin)) return;
      const tpl = createDesktopContextMenuTemplate(params, {
        locale: locale(), hasClipboardContent, copyLinkUrl,
        onPaste: () => { if (!created.isDestroyed()) wc.paste(); },
        onReplaceMisspelling: (s) => { if (!created.isDestroyed()) wc.replaceMisspelling(s); },
        onCopyLink: (u) => { void clipboard.writeText(u).catch((e: unknown) => log(`复制链接失败：${errMsg(e)}`)); },
      });
      if (tpl.length) Menu.buildFromTemplate(tpl).popup({ window: created });
    };
    if (!params.isEditable || params.editFlags.canPaste) { popup(false); return; }
    void clipboard.read().then((items) => popup(items.some((i) => i.types.length > 0)), (e: unknown) => { log(`读取剪贴板状态失败：${errMsg(e)}`); popup(false); });
  });
  wc.on("did-start-navigation", (d) => { if (d.isMainFrame && !d.isSameDocument) closeController.clearPendingReload(); });
  wc.on("will-prevent-unload", (e) => {
    const ask = (ok: DesktopShellTextKey, msg: DesktopShellTextKey, detail: DesktopShellTextKey) =>
      dialog.showMessageBoxSync(created, { type: "question", buttons: [t(ok), t("cancel")], defaultId: 1, cancelId: 1, title: appName, message: t(msg), detail: t(detail) }) === 0;
    closeController.handleWillPreventUnload(
      e, st.quitting, () => ask("reload", "reloadWarnTitle", "reloadWarnDetail"),
      prefs.get().backgroundRunning, () => ask("discardQuit", "quitWarnTitle", "quitWarnDetail"),
    );
  });
  created.on("focus", () => applyBadge(0));
  created.on("close", (e) => closeController.handleClose(e, created, st.quitting, prefs.get().backgroundRunning));
  created.on("leave-full-screen", () => closeController.handleLeaveFullScreen(created, st.quitting));
  created.on("closed", () => { closeController.clearPendingReload(); if (window === created) { window = undefined; st.ready = false; } });
  wc.on("render-process-gone", (_e, d) => { log(`界面进程退出：${d.reason}`); if (!st.quitting) void recover("界面进程已退出，请重新打开窗口。"); });
  return created;
}

function updateMenu(): void {
  Menu.setApplicationMenu(Menu.buildFromTemplate(createDesktopMenuTemplate({
    appName, platform: process.platform, locale: locale(), showUseInstalled: Boolean(app.isPackaged && st.dev),
    onFocusWindow: focusWindow, onOpenDataDir: () => { void shell.openPath(dataDir); },
    onOpenLog: () => { flushLogSync(); void shell.openPath(path.join(dataDir, "desktop.log")); },
    onRestartServices: () => requestStart(st.dev), onUseInstalled: () => requestStart(undefined),
    onCopyRepair: () => { void copyRepairInstructions(); }, onCommand: dispatchCommand,
    onReload: (focused) => {
      const w = liveWin();
      if (w && (!focused || focused === w)) closeController.requestReload(w);
      else focused?.webContents?.reload();
    },
  })));
}

async function copyRepairInstructions(): Promise<void> {
  let text = `Kulo 数据目录：${dataDir}`;
  try { text = await (st.recovery ?? new RecoveryManager(dataDir)).repairInstructions(); }
  catch { text += "\n恢复索引无法读取，请使用独立入口检查。"; }
  const launcher = app.isPackaged ? cfg.resolvePackagedRescuePath(process.resourcesPath, process.platform) : undefined;
  clipboard.writeText(`${text}${launcher ? `\n独立救援入口：${launcher}` : ""}`);
}

async function preparePackagedStateStorage(nodePath: string, appDir: string, manifest: ReturnType<typeof readReleaseIdentity>): Promise<void> {
  const marker = path.join(dataDir, "hub", "state-version.json");
  if (manifest.dataVersion !== STATE_DATA_VERSION || !fs.existsSync(marker)) return;
  let diskVer: unknown;
  try { diskVer = (JSON.parse(fs.readFileSync(marker, "utf8")) as { version?: unknown })?.version; } catch { return; }
  if (typeof diskVer !== "number" || !Number.isSafeInteger(diskVer) || diskVer < 1 || diskVer >= STATE_DATA_VERSION) return;
  await verifyReleaseIdentity(appDir, manifest);
  const env = buildRuntimeEnvironment(process.env, { dataDir, webDir: path.join(appDir, manifest.webDir) });
  await execFileAsync(nodePath, [path.join(appDir, manifest.runtimeEntry), "--prepare-state-storage"], {
    cwd: dataDir, env, timeout: 30_000, maxBuffer: 1024 * 1024, windowsHide: true,
  });
}

async function mountRendererWindow(opts: {
  origin: string; html: string; title: string; development: boolean; mcpAppSandboxOrigin?: string;
  status: Record<string, unknown>; controlReadyDir?: string; beforeReveal?: () => Promise<void>;
}): Promise<boolean> {
  st.origin = opts.origin;
  st.csp = cfg.desktopContentSecurityPolicy(opts.html, opts.origin, opts.development, { mcpAppSandboxOrigin: opts.mcpAppSandboxOrigin });
  const created = createWindow();
  created.webContents.setBackgroundThrottling(!opts.development);
  const ready = uiReady.wait(created.webContents.id, opts.origin);
  try { await Promise.all([created.loadURL(opts.origin), ready]); }
  catch (e) { uiReady.cancel(e instanceof Error ? e : new Error("界面启动失败。")); throw e; }
  if (st.quitting) return false;
  if (st.failure) throw st.failure;
  await opts.beforeReveal?.();
  if (st.failure) throw st.failure;
  created.setTitle(opts.title); st.ready = true;
  focusWindow(); updateMenu();
  writeStatus(path.join(dataDir, "desktop-status.json"), opts.status);
  if (opts.controlReadyDir) writeStatus(path.join(opts.controlReadyDir, "ready.json"), opts.status);
  st.booting = false;
  return true;
}

async function stopServices(releaseLease = true): Promise<void> {
  uiReady.cancel();
  st.origin = undefined; st.ready = false; st.attached = false;
  const [vite, hub] = [st.devServer, st.runtime];
  st.devServer = undefined; st.runtime = undefined; st.conn = undefined;
  const failed = (await Promise.allSettled([vite?.close(), hub?.close()])).find((r) => r.status === "rejected");
  if (failed?.status === "rejected") throw failed.reason;
  if (releaseLease && st.attempt && st.recovery) { await st.recovery.markStopped(st.attempt.attemptId); st.attempt = undefined; }
}

function watchDevControl(mode: cfg.DevelopmentMode): void {
  const file = path.join(mode.controlDir, "request.json");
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

async function tryMountAttachedHost(appDir: string): Promise<boolean> {
  const attached = await tryAttachExternalHostRuntime(dataDir);
  if (!attached) return false;
  if (st.quitting) return true;
  st.attached = true; st.token = attached.token; st.conn = attached; st.origin = attached.url;
  createWindow().webContents.setBackgroundThrottling(true);
  const headers = { Authorization: `Bearer ${attached.token}` };
  const [fetchedHtml, sandboxOrigin] = await Promise.all([
    fetch(`${attached.url}/`, { headers, signal: AbortSignal.timeout(5_000) }).then((r) => (r.ok ? r.text() : "")).catch(() => ""),
    fetch(`${attached.url}/api/mcp-apps/config`, { headers, signal: AbortSignal.timeout(2_000) })
      .then(async (r) => (r.ok ? cfg.localHttpOrigin((await r.json() as { sandboxOrigin?: unknown }).sandboxOrigin) : undefined)).catch(() => undefined),
  ]);
  if (st.quitting) return true;
  const fallback = path.join(appDir, "web/dist/index.html");
  const html = fetchedHtml || (fs.existsSync(fallback) ? fs.readFileSync(fallback, "utf8") : "");
  if (!await mountRendererWindow({
    origin: attached.url, html, title: appName, development: false, mcpAppSandboxOrigin: sandboxOrigin,
    status: { pid: process.pid, mode: "attached", hubOrigin: attached.url, rendererOrigin: attached.url },
  })) return true;
  flushPendingBootIntent();
  log(`${appName} 已附着到外部主机服务（${attached.url}）。`);
  return true;
}

async function startServices(mode: cfg.DevelopmentMode | undefined): Promise<void> {
  st.booting = true; st.failure = undefined;
  if (st.dev?.controlDir !== mode?.controlDir) { st.watcher?.close(); st.watcher = undefined; if (mode) watchDevControl(mode); }
  st.dev = mode;
  await stopServices();
  if (st.quitting) return;
  const appDir = app.getAppPath();
  if (!mode && await tryMountAttachedHost(appDir)) return;

  const nodePath = app.isPackaged ? cfg.resolvePackagedNodePath(process.resourcesPath, process.platform) : process.env.KULO_DESKTOP_NODE_PATH;
  if (!nodePath || !path.isAbsolute(nodePath)) throw new Error("未找到 Kulo 自带的 Node 运行环境。");
  fs.accessSync(nodePath, process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK);
  if (app.isPackaged && !mode) {
    const manifest = readReleaseIdentity(appDir);
    await preparePackagedStateStorage(nodePath, appDir, manifest);
    if (!st.recovery) {
      const mgr = new RecoveryManager(dataDir, { shellVersion: app.getVersion(), nodeMajor: manifest.nodeMajor, protocolVersion: 1, dataVersion: STATE_DATA_VERSION });
      await mgr.initializeBaseline(appDir, manifest);
      st.recovery = mgr;
    }
  }
  st.attempt = app.isPackaged && !mode && st.recovery ? await st.recovery.prepareLaunch() : undefined;
  const root = st.attempt?.root ?? appDir;
  const webDir = mode ? path.join(mode.root, "packages/web/dist") : path.join(root, st.attempt?.manifest.webDir ?? "web/dist");
  const entry = mode ? path.join(mode.root, "packages/desktop/dist/runtime.js") : path.join(root, st.attempt?.manifest.runtimeEntry ?? "dist/runtime.js");
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const env = buildRuntimeEnvironment(process.env, { dataDir, webDir, ...(!mode ? { appRoot: root, trustedRoot: appDir, shellVersion: app.getVersion() } : {}) });
  const service = startNodeService<RuntimeReady>({
    nodePath, entry, cwd: dataDir, env, onOutput: (s) => log(s.trimEnd()),
    validateReady: (m) => {
      if (!m || typeof m !== "object") return;
      const v = m as { type?: unknown; url?: unknown; token?: unknown; mcpAppSandboxOrigin?: unknown };
      const url = cfg.localHttpOrigin(v.url), sb = cfg.localHttpOrigin(v.mcpAppSandboxOrigin);
      if (v.type === "ready" && url && typeof v.token === "string" && /^[a-f0-9]{64}$/.test(v.token)) {
        return { url, token: v.token, ...(sb && sb !== url ? { mcpAppSandboxOrigin: sb } : {}) };
      }
    },
    onExit: (code, sig) => { log(`Hub 进程退出：${code ?? sig}`); if (!st.quitting && !st.booting && st.runtime === service) void recover("后台服务已退出。"); },
  });
  st.runtime = service;
  createWindow().webContents.setBackgroundThrottling(!mode);
  if (st.attempt && st.recovery && service.child.pid) await st.recovery.trackProcess(st.attempt.attemptId, service.child.pid);
  const ready = await service.ready;
  if (st.quitting) return;
  st.token = ready.token; st.conn = ready;
  let uiOrigin = ready.url;
  if (mode) {
    const server = startNodeService<string>({
      nodePath, entry: path.join(mode.root, "packages/desktop/scripts/dev-server.mjs"), cwd: dataDir,
      env: { ...env, KULO_DESKTOP_DEV_ROOT: mode.root, KULO_DESKTOP_HUB_URL: ready.url }, onOutput: (s) => log(s.trimEnd()),
      validateReady: (m) => (m && typeof m === "object" && (m as { type?: unknown }).type === "ready" ? cfg.localHttpOrigin((m as { url?: unknown }).url) : undefined),
      onExit: () => { if (!st.quitting && !st.booting && st.devServer === server) void recover("开发服务器已退出。"); },
    });
    st.devServer = server;
    uiOrigin = await server.ready;
    if (st.quitting) return;
  }
  const status = {
    pid: process.pid, mode: mode ? "development" : "installed", hubOrigin: ready.url, rendererOrigin: uiOrigin,
    ...(st.attempt ? { compositionId: st.attempt.releaseId } : {}),
  };
  if (!await mountRendererWindow({
    origin: uiOrigin, html: fs.readFileSync(path.join(webDir, "index.html"), "utf8"),
    title: mode ? `${appName} · 开发模式` : appName, development: Boolean(mode),
    mcpAppSandboxOrigin: ready.mcpAppSandboxOrigin, status, controlReadyDir: mode?.controlDir,
    beforeReveal: async () => {
      if (service.child.exitCode !== null || service.child.signalCode !== null) throw new Error("后台服务在界面就绪前退出。");
      if (st.attempt && st.recovery) await st.recovery.markReady(st.attempt.attemptId);
    },
  })) return;
  flushPendingBootIntent();
  log(`${appName} 已启动（${status.mode}）。`);
}

async function recover(message: string): Promise<void> {
  if (st.dialog || st.quitting) return;
  if (st.recovery && st.attempt && !st.dev) {
    if (st.recoveryFor === st.attempt.attemptId) return;
    st.recoveryFor = st.attempt.attemptId;
    requestStart(undefined, { attemptId: st.attempt.attemptId, error: new Error(message) });
    return;
  }
  await showRecoveryDialog();
}

async function showRecoveryDialog(): Promise<void> {
  if (st.dialog || st.quitting) return;
  st.dialog = true; bootIntentQueue.clear();
  const r = await dialog.showMessageBox({
    type: "error", title: appName, message: "Kulo 暂时无法启动。",
    buttons: ["重试修复", "复制修复信息", "退出"], defaultId: 0, cancelId: 2,
  });
  st.dialog = false;
  if (r.response === 0) requestStart(st.dev);
  else if (r.response === 1) { await copyRepairInstructions(); app.quit(); }
  else app.quit();
}

async function recordFailedAttempt(error: unknown): Promise<boolean> {
  const failed = st.attempt;
  await stopServices(false);
  if (!failed || !st.recovery) return false;
  st.attempt = undefined;
  return (await st.recovery.markFailed(failed.attemptId, error)) !== null;
}

function requestStart(mode: cfg.DevelopmentMode | undefined, failure?: { attemptId: string; error: Error }): void {
  st.transition = st.transition.then(async () => {
    if (st.quitting) return;
    try {
      if (failure && st.attempt?.attemptId !== failure.attemptId) return;
      if (failure && !await recordFailedAttempt(failure.error)) throw failure.error;
      for (let i = 0; i < 3; i++) {
        try { await startServices(mode); return; }
        catch (e) { st.booting = false; bootIntentQueue.clear(); if (mode || !await recordFailedAttempt(e) || i === 2) throw e; }
      }
    } catch (e) {
      st.booting = false; bootIntentQueue.clear();
      await stopServices().catch((c: unknown) => log(errMsg(c, "后台关闭失败。")));
      log(errMsg(e, "Kulo 启动失败。")); flushLogSync();
      if (!st.quitting) await showRecoveryDialog();
    } finally { if (failure && st.recoveryFor === failure.attemptId) st.recoveryFor = undefined; }
  });
}

if (!app.requestSingleInstanceLock() || process.argv.includes("--kulo-quit")) {
  app.quit();
} else {
  writeStatus(path.join(dataDir, "desktop-status.json"), { pid: process.pid, mode: "starting" });
  app.on("second-instance", (_e, args) => {
    if (args.includes("--kulo-quit")) { app.quit(); return; }
    try { const mode = cfg.parseDevelopmentMode(args); if (mode) requestStart(mode); else focusWindow(); }
    catch (e) { dialog.showErrorBox("无法进入开发模式", errMsg(e, "无效开发配置。")); }
  });
  app.on("activate", focusWindow);
  app.on("window-all-closed", () => { if (!st.quitting && !st.booting && !st.dialog && !prefs.get().backgroundRunning) app.quit(); });
  app.on("before-quit", (e) => {
    e.preventDefault();
    if (st.quitting) return;
    st.quitting = true;
    bootIntentQueue.clear(); windowState.flush(); windowState.detach();
    notifications.dispose(); applyBadge(0); trayController.dispose();
    st.watcher?.close(); st.watcher = undefined;
    void Promise.all([stopServices(), fileActions.close()]).then(async () => {
      fs.rmSync(path.join(dataDir, "desktop-status.json"), { force: true });
      await logger.flush().catch(() => {}); flushLogSync(); app.exit(0);
    }).catch((err: unknown) => { log(errMsg(err, "后台关闭失败。")); flushLogSync(); app.exit(1); });
  });
  process.once("exit", flushLogSync);
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => app.quit());
  void app.whenReady().then(() => {
    const ipcCtx = { ipc: ipcMain, owner: () => window, rendererOrigin: () => st.origin };
    configureSession();
    registerTrustedIpc({
      ...ipcCtx, denied: "无法从此页面打开文件。",
      routes: [
        { channel: "kulo:open-file", fn: (_e, id, target) => fileActions.openFile(id, target) },
        { channel: "kulo:save-file", fn: (_e, id) => fileActions.saveFile(id) },
        { channel: "kulo:ui-ready", fn: (e) => { uiReady.acknowledge(e.sender.id, e.senderFrame!.origin); } },
        { channel: "kulo:notify", fn: (_e, p) => notifications.notify(p) },
        { channel: "kulo:badge-set", fn: (_e, v) => { const n = normalizeDesktopBadgeCount(v); if (n === null) throw new Error("应用角标参数无效。"); applyBadge(n); } },
      ],
    });
    configureDesktopDirectoryPickerHandlers({ ...ipcCtx, picker: directoryPicker });
    configureDesktopPreferenceHandlers({ ...ipcCtx, preferences: prefs });
    configureDesktopSystemPermissionHandlers({ ...ipcCtx, permissions: systemPermissions });
    trayController.sync(prefs.get().backgroundRunning);
    nativeTheme.on("updated", () => {
      trayController.refreshTheme();
      if (window && !window.isDestroyed()) {
        window.setBackgroundColor(resolveWindowBackgroundColor(nativeTheme.shouldUseDarkColors));
      }
    });
    powerMonitor.on("resume", () => { if (!st.quitting && !st.attached && st.runtime?.child.connected) st.runtime.child.send({ type: "system-resume" }, () => {}); });
    app.setAboutPanelOptions({ applicationName: appName, applicationVersion: app.getVersion(), copyright: "Kulo" });
    updateMenu();
    requestStart(cfg.parseDevelopmentMode(process.argv));
  }).catch((e: unknown) => { bootIntentQueue.clear(); log(errMsg(e, "无法初始化桌面客户端。")); flushLogSync(); void showRecoveryDialog(); });
}
