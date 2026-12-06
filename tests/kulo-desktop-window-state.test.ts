import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { IpcMain, IpcMainInvokeEvent, MenuItemConstructorOptions } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDesktopIntentQueue, type DesktopBootIntent } from "../packages/desktop/src/desktop-intent-queue.js";
import {
  createDesktopContextMenuTemplate, createDesktopMenuTemplate, createMainWindowCloseController,
  DESKTOP_APP_COMMANDS, isDesktopAppCommand, shouldRevealWindowForCommand, type DesktopAppCommand,
} from "../packages/desktop/src/desktop-menu.js";
import {
  configureDesktopPreferenceHandlers, createDesktopPreferencesStore, DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES,
  DEFAULT_DESKTOP_PREFERENCES, DESKTOP_PREFERENCES_CHANNELS, DESKTOP_PREFERENCES_FILENAME,
  readDesktopPreferencesFile, writeDesktopPreferencesFile,
} from "../packages/desktop/src/desktop-preferences.js";
import {
  createDesktopTrayController, createDesktopTrayMenuTemplate, loadDesktopTrayIcon, type ManagedTray,
} from "../packages/desktop/src/desktop-tray.js";
import {
  createDesktopNotifications, formatDockBadgeText, normalizeDesktopBadgeCount, normalizeDesktopNotificationPayload,
} from "../packages/desktop/src/notifications.js";
import {
  createDesktopWindowStateStore, DEFAULT_WINDOW_HEIGHT, DEFAULT_WINDOW_WIDTH, DESKTOP_WINDOW_STATE_FILENAME,
  MIN_WINDOW_HEIGHT, MIN_WINDOW_WIDTH, readDesktopWindowStateFile, resolveWindowLaunchOptions,
  writeDesktopWindowStateFile, type DisplayWorkAreaLike, type ManagedWindowForState, type WindowRect,
  type WindowStateEventName,
} from "../packages/desktop/src/window-state.js";
import { useTempDir } from "./helpers/temp-env.js";

afterEach(() => vi.useRealTimers());

const j = path.join;
const td = () => useTempDir("kulo-win-");
const macbook: DisplayWorkAreaLike = { workArea: { x: 0, y: 25, width: 1512, height: 957 } };
const minDims = { minWidth: MIN_WINDOW_WIDTH, minHeight: MIN_WINDOW_HEIGHT };
const rect = (x: number, y: number, width: number, height: number, isMaximized = false, isFullScreen = false) =>
  ({ x, y, width, height, isMaximized, isFullScreen });

function withRoDir(fn: (dir: string) => void) {
  const dir = td();
  fs.chmodSync(dir, 0o500);
  try {
    fn(dir);
  } finally {
    fs.chmodSync(dir, 0o700);
  }
}

function mkSymlinkJson(filename: string, data: unknown) {
  const out = j(td(), "out.json");
  fs.writeFileSync(out, JSON.stringify(data), { mode: 0o600 });
  const link = j(td(), filename);
  fs.symlinkSync(out, link);
  return { out, link };
}

type FakeWinOpts = {
  workArea?: WindowRect;
  echoNormal?: boolean;
};

function fakeWindow(bounds: WindowRect, opts: FakeWinOpts = {}) {
  const map = new Map<WindowStateEventName, Set<() => void>>();
  const s = { destroyed: false, visible: false, minimized: false, maximized: false, fullScreen: false };
  let cur: WindowRect = { ...bounds };
  let norm: WindowRect = { ...bounds };
  const area = opts.workArea ?? macbook.workArea;
  const emit = (ev: WindowStateEventName) => {
    for (const fn of [...(map.get(ev) ?? [])]) fn();
  };
  return {
    s,
    isDestroyed: () => s.destroyed,
    isVisible: () => s.visible,
    isMinimized: () => s.minimized,
    isMaximized: () => s.maximized,
    isFullScreen: () => s.fullScreen,
    getBounds: () => ({ ...cur }),
    getNormalBounds: () => ((s.maximized || s.fullScreen) && opts.echoNormal ? { ...cur } : { ...norm }),
    show: vi.fn(() => {
      s.visible = true;
    }),
    maximize: vi.fn(() => {
      s.maximized = true;
      cur = { ...area };
      emit("resize");
      emit("maximize");
    }),
    setFullScreen: vi.fn(),
    on: (ev: WindowStateEventName, fn: () => void) => {
      const set = map.get(ev) ?? new Set();
      set.add(fn);
      map.set(ev, set);
    },
    removeListener: (ev: WindowStateEventName, fn: () => void) => map.get(ev)?.delete(fn),
    emit,
    setBounds: (b: WindowRect, n?: WindowRect) => {
      cur = { ...b };
      if (n) norm = { ...n };
      else if (!s.maximized && !s.fullScreen && !s.minimized) norm = { ...b };
    },
    listenerCount: (ev: WindowStateEventName) => map.get(ev)?.size ?? 0,
  } satisfies ManagedWindowForState & Record<string, unknown>;
}

type MountOpts = {
  debounceMs?: number;
  echoNormal?: boolean;
  reveal?: boolean;
  onLog?: (m: string) => void;
};

function mountWin(dataDir: string, bounds?: WindowRect, opts: MountOpts = {}) {
  const store = createDesktopWindowStateStore({ dataDir, debounceMs: opts.debounceMs, onLog: opts.onLog });
  const launch = store.resolveLaunchOptions([macbook], macbook);
  const b = bounds ?? { x: launch.x ?? 66, y: launch.y ?? 40, width: launch.width, height: launch.height };
  const win = fakeWindow(b, { echoNormal: opts.echoNormal });
  store.attach(win, launch);
  if (opts.reveal !== false) store.reveal(win);
  const file = j(dataDir, DESKTOP_WINDOW_STATE_FILENAME);
  return { store, launch, win, file, read: () => readDesktopWindowStateFile(file) };
}

describe("desktop window geometry and state persistence", () => {
  it("resolves defaults, multi-monitor coordinates, disconnected relocations, and clamping", () => {
    const small: DisplayWorkAreaLike = { workArea: { x: 0, y: 25, width: 1280, height: 775 } };
    const right: DisplayWorkAreaLike = { workArea: { x: 1512, y: 25, width: 2560, height: 1415 } };
    const left: DisplayWorkAreaLike = { workArea: { x: -1920, y: 0, width: 1920, height: 1080 } };
    const above: DisplayWorkAreaLike = { workArea: { x: 0, y: -1080, width: 1920, height: 1080 } };
    const cases: Array<[Parameters<typeof resolveWindowLaunchOptions>[0], DisplayWorkAreaLike[], Record<string, unknown>]> = [
      [undefined, [macbook], { width: DEFAULT_WINDOW_WIDTH, height: DEFAULT_WINDOW_HEIGHT, ...minDims, isMaximized: false, isFullScreen: false }],
      [undefined, [small], { width: 1280, height: 775, ...minDims, isMaximized: false, isFullScreen: false }],
      [rect(-1800, 90, 1440, 900), [left, macbook], { ...rect(-1800, 90, 1440, 900), ...minDims }],
      [rect(1800, 120, 1800, 1100, true), [macbook], { ...rect(0, 25, 1512, 957, true), ...minDims }],
      [rect(2000, 100, 1000, 700, false, true), [macbook], { ...rect(256, 154, 1000, 700, false, true), ...minDims }],
      [rect(300, 100, 1800, 1100), [macbook], { ...rect(0, 25, 1512, 957), ...minDims }],
      [rect(100, -30, 1000, 700), [macbook], { x: 100, y: 25, width: 1000, height: 700 }],
      [rect(100, -200, 1000, 700), [above, macbook], { x: 100, y: -200, width: 1000, height: 700 }],
      [rect(1600, 80, 1600, 1000), [macbook, right], { x: 1600, y: 80, width: 1600, height: 1000 }],
    ];
    for (const [saved, displays, expected] of cases) {
      expect(resolveWindowLaunchOptions(saved, displays, displays.includes(small) ? small : macbook)).toMatchObject(expected);
    }
  });

  it("persists maximize, async fullscreen, debounced resizes, hidden/minimized states, and file guards", () => {
    vi.useFakeTimers();
    const dir = td();
    const m1 = mountWin(dir, { x: 66, y: 40, width: 1380, height: 920 }, { echoNormal: true });
    expect([m1.launch.isMaximized, m1.win.maximize.mock.calls.length]).toEqual([false, 0]);
    m1.win.s.maximized = true;
    m1.win.setBounds(macbook.workArea);
    m1.win.emit("maximize");
    m1.store.flush();
    m1.store.detach();
    expect([fs.statSync(m1.file).mode & 0o777, m1.read()]).toEqual([0o600, rect(66, 40, 1380, 920, true)]);
    const m2 = mountWin(dir, undefined, { echoNormal: true });
    expect(m2.launch).toEqual({ ...rect(66, 40, 1380, 920, true), ...minDims });
    expect(m2.win.maximize).toHaveBeenCalledTimes(1);
    m2.win.s.maximized = false;
    m2.win.setBounds({ x: 120, y: 80, width: 1100, height: 760 });
    m2.win.emit("unmaximize");
    m2.store.reveal(m2.win);
    expect([m2.win.maximize.mock.calls.length, m2.win.show.mock.calls.length]).toEqual([1, 2]);
    expect(m2.read()).toEqual(rect(120, 80, 1100, 760));
    m2.store.detach();
    const fsDir = td();
    const mf1 = mountWin(fsDir, { x: 100, y: 60, width: 1200, height: 820 });
    mf1.win.s.fullScreen = true;
    mf1.win.setBounds({ x: 0, y: 0, width: 1512, height: 982 }, { x: 100, y: 60, width: 1200, height: 820 });
    mf1.win.emit("enter-full-screen");
    mf1.store.flush();
    mf1.store.detach();
    const mf2 = mountWin(fsDir);
    expect(mf2.win.setFullScreen).toHaveBeenCalledWith(true);
    mf2.win.setBounds({ x: 0, y: 0, width: 1512, height: 982 });
    for (const ev of ["resize", "move", "unmaximize"] as const) mf2.win.emit(ev);
    vi.advanceTimersByTime(400);
    mf2.store.flush();
    expect(mf2.read()).toEqual(rect(100, 60, 1200, 820, false, true));
    mf2.win.s.fullScreen = true;
    mf2.win.emit("enter-full-screen");
    mf2.win.s.fullScreen = false;
    mf2.win.setBounds({ x: 100, y: 60, width: 1200, height: 820 });
    mf2.win.emit("leave-full-screen");
    expect(mf2.read()).toEqual(rect(100, 60, 1200, 820));
    mf2.store.detach();
    const db = mountWin(td(), { x: 66, y: 40, width: 1380, height: 920 }, { debounceMs: 250 });
    db.win.setBounds({ x: 20, y: 25, width: 1400, height: 900 });
    db.win.emit("resize");
    vi.advanceTimersByTime(100);
    expect(fs.existsSync(db.file)).toBe(false);
    db.win.setBounds(macbook.workArea);
    db.win.emit("move");
    db.win.emit("resize");
    vi.advanceTimersByTime(250);
    expect(db.read()).toEqual(rect(0, 25, 1512, 957));
    db.win.setBounds({ x: 200, y: 120, width: 980, height: 700 });
    db.win.emit("resize");
    db.store.flush();
    expect(db.read()).toEqual(rect(200, 120, 980, 700));
    db.store.detach();
    const hDir = td();
    const mh = mountWin(hDir, { x: 80, y: 50, width: 1300, height: 860 });
    mh.win.s.maximized = true;
    mh.win.setBounds(macbook.workArea, { x: 80, y: 50, width: 1300, height: 860 });
    mh.win.emit("maximize");
    mh.win.emit("close");
    mh.win.s.visible = false;
    mh.win.s.maximized = false;
    mh.win.setBounds({ x: 0, y: 0, width: 400, height: 560 });
    mh.store.flush();
    expect(mh.read()).toEqual(rect(80, 50, 1300, 860, true));
    mh.win.s.visible = true;
    mh.win.s.minimized = true;
    mh.win.setBounds({ x: -32000, y: -32000, width: 160, height: 28 });
    mh.store.flush();
    expect(mh.read()).toEqual(rect(80, 50, 1300, 860, true));
    mh.store.detach();
    const ab = mountWin(hDir, { x: 80, y: 50, width: 1300, height: 860 }, { reveal: false });
    ab.win.emit("resize");
    ab.store.flush();
    ab.store.detach();
    expect(ab.read()).toEqual(rect(80, 50, 1300, 860, true));
    expect([ab.win.listenerCount("resize"), ab.win.listenerCount("close")]).toEqual([0, 0]);
    const cDir = td();
    const cFile = j(cDir, DESKTOP_WINDOW_STATE_FILENAME);
    const bs = { formatVersion: 1, width: 1200, height: 800, isMaximized: false, isFullScreen: false };
    const bads = [
      "{broken", "[]",
      ...[
        { ...bs, formatVersion: 2 }, { ...bs, x: 100 }, { ...bs, width: 0 },
        { ...bs, isMaximized: "yes" }, { ...bs, extra: 1 },
      ].map((v) => JSON.stringify(v)),
    ];
    for (const bad of bads) {
      fs.writeFileSync(cFile, bad, { mode: 0o600 });
      expect(() => readDesktopWindowStateFile(cFile)).toThrow();
    }
    const logs: string[] = [];
    expect(createDesktopWindowStateStore({ dataDir: cDir, onLog: (m) => logs.push(m) }).get()).toBeUndefined();
    expect(logs).toHaveLength(1);
    const valid = { formatVersion: 1, ...rect(50, 50, 1000, 700) };
    const sym = mkSymlinkJson(DESKTOP_WINDOW_STATE_FILENAME, valid);
    expect(() => readDesktopWindowStateFile(sym.link)).toThrow();
    expect(() => writeDesktopWindowStateFile(sym.link, rect(100, 100, 1200, 800, true))).toThrow("不可用");
    expect(JSON.parse(fs.readFileSync(sym.out, "utf8"))).toEqual(valid);
    withRoDir((roDir) => {
      const wLogs: string[] = [];
      const ro = mountWin(roDir, { x: 100, y: 60, width: 1200, height: 800 }, { onLog: (m) => wLogs.push(m) });
      expect(() => ro.store.flush()).not.toThrow();
      expect(wLogs.some((l) => l.includes("保存窗口状态失败"))).toBe(true);
      ro.store.detach();
    });
  });
});

describe("desktop preferences, tray, menus, close controller, notifications, and intent queue", () => {
  it("persists preferences, migrates legacy format, guards invalid/symlink/ro, and enforces IPC auth", async () => {
    const dir = td();
    const onChange = vi.fn();
    const store = createDesktopPreferencesStore({ dataDir: dir, onChange });
    expect(store.get()).toEqual(DEFAULT_DESKTOP_PREFERENCES);
    const p1 = { backgroundRunning: false, notifications: { enabled: true, sound: false, badge: true } };
    expect(store.update({ backgroundRunning: false })).toEqual(p1);
    expect(onChange).toHaveBeenCalledWith(p1);
    const p2 = { backgroundRunning: false, notifications: { enabled: true, sound: true, badge: false } };
    expect(store.update({ notifications: { sound: true, badge: false } })).toEqual(p2);
    const file = j(dir, DESKTOP_PREFERENCES_FILENAME);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const p3 = { backgroundRunning: true, notifications: { enabled: false, sound: true, badge: false } };
    expect(createDesktopPreferencesStore({ dataDir: dir }).update({ backgroundRunning: true, notifications: { enabled: false } })).toEqual(p3);
    expect(readDesktopPreferencesFile(file)).toEqual(p3);
    const leg = j(td(), DESKTOP_PREFERENCES_FILENAME);
    fs.writeFileSync(leg, JSON.stringify({ formatVersion: 1, backgroundRunning: false }), { mode: 0o600 });
    expect(readDesktopPreferencesFile(leg)).toEqual({
      backgroundRunning: false, notifications: { ...DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES },
    });
    const badDir = td();
    const badChange = vi.fn();
    const badStore = createDesktopPreferencesStore({ dataDir: badDir, onChange: badChange });
    for (const v of [
      null, undefined, [], {}, { backgroundRunning: "true" }, { backgroundRunning: 1 }, { unknown: true },
      { backgroundRunning: false, extra: 1 }, { notifications: null }, { notifications: {} },
      { notifications: { enabled: "yes" } }, { notifications: { sound: 1 } }, { notifications: { badge: true, extra: false } },
    ]) expect(() => badStore.update(v)).toThrow();
    expect([badChange.mock.calls.length, fs.existsSync(j(badDir, DESKTOP_PREFERENCES_FILENAME))]).toEqual([0, false]);
    fs.writeFileSync(j(badDir, DESKTOP_PREFERENCES_FILENAME), "{broken", { mode: 0o600 });
    const logs: string[] = [];
    expect(createDesktopPreferencesStore({ dataDir: badDir, onLog: (m) => logs.push(m) }).get()).toEqual(DEFAULT_DESKTOP_PREFERENCES);
    expect(logs).toHaveLength(1);
    const sym = mkSymlinkJson(DESKTOP_PREFERENCES_FILENAME, { formatVersion: 1, backgroundRunning: false });
    expect(() => readDesktopPreferencesFile(sym.link)).toThrow();
    expect(() => writeDesktopPreferencesFile(sym.link, DEFAULT_DESKTOP_PREFERENCES)).toThrow("不可用");
    expect(JSON.parse(fs.readFileSync(sym.out, "utf8")).backgroundRunning).toBe(false);
    withRoDir((roDir) => {
      const ro = createDesktopPreferencesStore({ dataDir: roDir });
      expect(() => ro.update({ backgroundRunning: false })).toThrow("无法保存桌面偏好设置");
      expect(ro.get().backgroundRunning).toBe(true);
    });
    const origin = "http://127.0.0.1:7799";
    const mf = { origin };
    const owner = { isDestroyed: vi.fn(() => false), webContents: { mainFrame: mf, isDestroyed: vi.fn(() => false) } };
    const ev = { sender: owner.webContents, senderFrame: mf } as unknown as IpcMainInvokeEvent;
    const map = new Map<string, (e: IpcMainInvokeEvent, ...a: unknown[]) => unknown>();
    let curOwner: typeof owner | undefined = owner;
    let curOrigin: string | undefined = origin;
    configureDesktopPreferenceHandlers({
      ipc: { handle: (ch: string, fn: (e: IpcMainInvokeEvent, ...a: unknown[]) => unknown) => map.set(ch, fn) } as Pick<IpcMain, "handle">,
      preferences: createDesktopPreferencesStore({ dataDir: td() }),
      owner: () => curOwner, rendererOrigin: () => curOrigin,
    });
    const inv = (ch: string, s = ev, ...a: unknown[]) => Promise.resolve().then(() => map.get(ch)!(s, ...a));
    const { get, set } = DESKTOP_PREFERENCES_CHANNELS;
    await expect(inv(get)).resolves.toEqual(DEFAULT_DESKTOP_PREFERENCES);
    await expect(inv(set, ev, { backgroundRunning: false, notifications: { sound: true } }))
      .resolves.toEqual({ backgroundRunning: false, notifications: { enabled: true, sound: true, badge: true } });
    for (const [ch, args] of [[get, ["extra"]], [set, []], [set, [{ backgroundRunning: true }, "extra"]]] as const) {
      await expect(inv(ch, ev, ...args)).rejects.toThrow("参数无效");
    }
    for (const bad of [{ sender: {}, senderFrame: mf }, { sender: owner.webContents, senderFrame: { origin } }, { sender: owner.webContents, senderFrame: null }]) {
      await expect(inv(get, bad as unknown as IpcMainInvokeEvent)).rejects.toThrow("无法从此页面");
      await expect(inv(set, bad as unknown as IpcMainInvokeEvent, { backgroundRunning: true })).rejects.toThrow("无法从此页面");
    }
    curOrigin = undefined;
    await expect(inv(get)).rejects.toThrow("无法从此页面");
    curOrigin = origin;
    curOwner = undefined;
    await expect(inv(set, ev, { backgroundRunning: true })).rejects.toThrow("无法从此页面");
  });

  it("manages tray lifecycle, cross-platform theme refresh, template icons, and shipped assets", () => {
    const mkTray = () => {
      let destroyed = false;
      const clicks: Array<() => void> = [];
      return {
        setToolTip: vi.fn(), setContextMenu: vi.fn(), setImage: vi.fn(),
        on: vi.fn((_e: "click", fn: () => void) => clicks.push(fn)),
        destroy: vi.fn(() => {
          destroyed = true;
        }),
        isDestroyed: () => destroyed,
        emitClick: () => clicks.forEach((fn) => fn()),
      } satisfies ManagedTray & { emitClick: () => void };
    };
    const cbs = { onFocusWindow: vi.fn(), onNewTopic: vi.fn(), onOpenSettings: vi.fn(), onQuit: vi.fn() };
    const devMenu = createDesktopTrayMenuTemplate({ appName: "Kulo Dev", ...cbs });
    expect(devMenu.map((i) => i.label ?? i.type)).toEqual(["显示 Kulo Dev", "新建话题", "设置…", "separator", "退出 Kulo Dev"]);
    for (const item of devMenu) item.click?.(item as never, undefined, {} as never);
    expect([cbs.onFocusWindow, cbs.onNewTopic, cbs.onOpenSettings, cbs.onQuit].map((m) => m.mock.calls.length)).toEqual([1, 1, 1, 1]);
    expect(createDesktopTrayMenuTemplate({ appName: "Kulo", ...cbs }).map((i) => i.label ?? i.type))
      .toEqual(["显示 Kulo", "新建话题", "设置…", "separator", "退出 Kulo"]);
    const trays: ReturnType<typeof mkTray>[] = [];
    let dark = false;
    const ctrl = createDesktopTrayController({
      appName: "Kulo Dev", platform: "darwin",
      createTray: () => {
        const t = mkTray();
        trays.push(t);
        return t;
      },
      resolveIcon: (b) => (b ? (dark ? "badge-dark" : "badge-light") : "template"),
      buildMenu: (template: MenuItemConstructorOptions[]) => ({ template }),
      ...cbs,
    });
    ctrl.sync(true);
    expect([ctrl.isActive(), trays[0]!.on.mock.calls.length]).toEqual([true, 0]);
    expect(trays[0]!.setToolTip).toHaveBeenCalledWith("Kulo Dev");
    expect(trays[0]!.setImage).toHaveBeenCalledWith("template");
    ctrl.setBadge(3);
    expect(trays[0]!.setImage).toHaveBeenLastCalledWith("badge-light");
    expect(trays[0]!.setToolTip).toHaveBeenLastCalledWith("Kulo Dev · 3 条未读");
    dark = true;
    ctrl.refreshTheme();
    expect(trays[0]!.setImage).toHaveBeenLastCalledWith("badge-dark");
    ctrl.setBadge(120);
    expect(trays[0]!.setToolTip).toHaveBeenLastCalledWith("Kulo Dev · 99+ 条未读");
    ctrl.setBadge(0);
    expect(trays[0]!.setImage).toHaveBeenLastCalledWith("template");
    ctrl.sync(true);
    expect(trays[0]!.setContextMenu).toHaveBeenCalledTimes(2);
    ctrl.sync(false);
    expect(trays[0]!.destroy).toHaveBeenCalledOnce();
    ctrl.sync(true);
    expect(trays).toHaveLength(2);
    ctrl.dispose();
    ctrl.sync(true);
    expect(ctrl.isActive()).toBe(false);
    let wDark = false;
    const wTray = mkTray();
    const wFocus = vi.fn();
    const wCtrl = createDesktopTrayController({
      appName: "Kulo", platform: "win32", createTray: () => wTray,
      resolveIcon: (b) => `${b ? "badge" : "plain"}-${wDark ? "dark" : "light"}`,
      buildMenu: (t) => t, onFocusWindow: wFocus, onNewTopic: vi.fn(), onOpenSettings: vi.fn(), onQuit: vi.fn(),
    });
    wCtrl.sync(true);
    expect(wTray.setImage).toHaveBeenLastCalledWith("plain-light");
    wDark = true;
    wCtrl.refreshTheme();
    expect(wTray.setImage).toHaveBeenLastCalledWith("plain-dark");
    wTray.emitClick();
    expect(wFocus).toHaveBeenCalledOnce();
    wCtrl.dispose();
    const img = () => ({ isEmpty: () => false, setTemplateImage: vi.fn() });
    const [mImg, bImg, wImg] = [img(), img(), img()];
    expect(loadDesktopTrayIcon("/t.png", () => mImg, "darwin")).toBe(mImg);
    expect(mImg.setTemplateImage).toHaveBeenCalledWith(true);
    loadDesktopTrayIcon("/b.png", () => bImg, "darwin", { template: false });
    expect(bImg.setTemplateImage).toHaveBeenCalledWith(false);
    loadDesktopTrayIcon("/t.png", () => wImg, "win32");
    expect(wImg.setTemplateImage).not.toHaveBeenCalled();
    expect(() => loadDesktopTrayIcon("/x.png", () => ({ isEmpty: () => true, setTemplateImage: vi.fn() }), "darwin"))
      .toThrow("无法加载任务栏常驻图标");
    const assets = fileURLToPath(new URL("../packages/desktop/assets/", import.meta.url));
    const ico = fs.readFileSync(j(assets, "kulo.ico"));
    expect([ico.readUInt16LE(0), ico.readUInt16LE(2), ico.readUInt16LE(4)]).toEqual([0, 1, 7]);
    const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    for (const base of ["kulo-trayTemplate", "kulo-tray-badge-light", "kulo-tray-badge-dark", "kulo-tray-light", "kulo-tray-dark"]) {
      for (const [suf, sz] of [["", 22], ["@2x", 44]] as const) {
        const b = fs.readFileSync(j(assets, `${base}${suf}.png`));
        expect([b.subarray(0, 8).equals(sig), b.readUInt32BE(16), b.readUInt32BE(20)]).toEqual([true, sz, sz]);
      }
    }
  });

  it("builds app/context menus, manages close lifecycle, and wires shell.ts theme/intent sync", () => {
    const cmds: DesktopAppCommand[] = [];
    const reload = vi.fn();
    const menuOf = (appName: string) => createDesktopMenuTemplate({
      appName, platform: "darwin", showUseInstalled: false,
      onFocusWindow: vi.fn(), onOpenDataDir: vi.fn(), onOpenLog: vi.fn(),
      onRestartServices: vi.fn(), onUseInstalled: vi.fn(), onCopyRepair: vi.fn(),
      onReload: reload, onCommand: (c) => cmds.push(c),
    }).flatMap((s) => (Array.isArray(s.submenu) ? s.submenu : []));
    const items = menuOf("Kulo Dev");
    expect([items.some((i) => i.label === "显示 Kulo Dev"), items.some((i) => i.label === "显示 Kulo")]).toEqual([true, false]);
    for (const [role, label] of [
      ["about", "关于 Kulo Dev"], ["hide", "隐藏 Kulo Dev"], ["quit", "退出 Kulo Dev"],
      ["close", "关闭窗口"], ["pasteAndMatchStyle", "粘贴并匹配样式"], ["minimize", "最小化"],
    ] as const) expect(items.some((i) => i.role === role && i.label === label)).toBe(true);
    expect(items.some((i) => i.role === "zoomIn" && i.accelerator === "CmdOrCtrl+=")).toBe(true);
    const relItems = menuOf("Kulo");
    expect(relItems.some((i) => i.label === "显示 Kulo") && relItems.some((i) => i.role === "quit" && i.label === "退出 Kulo")).toBe(true);
    const byAcc = new Map(items.filter((i) => i.accelerator).map((i) => [i.accelerator!, i]));
    for (const [acc, expected] of [
      ["CmdOrCtrl+,", "open-settings"], ["CmdOrCtrl+N", "new-topic"], ["CmdOrCtrl+S", "save-active"],
      ["CmdOrCtrl+F", "find-in-conversation"], ["CmdOrCtrl+K", "search-conversations"],
      ["CmdOrCtrl+\\", "toggle-left-panel"], ["CmdOrCtrl+Shift+\\", "toggle-right-panel"],
      ["CmdOrCtrl+1", "open-main-chat"], ["CmdOrCtrl+.", "stop-generation"], ["CmdOrCtrl+Shift+C", "copy-last-reply"],
    ] as const) {
      byAcc.get(acc)!.click?.({} as never, undefined, {} as never);
      expect(cmds.at(-1)).toBe(expected);
    }
    byAcc.get("CmdOrCtrl+R")!.click?.({} as never, { webContents: { reload: vi.fn() } } as never, {} as never);
    expect(reload).toHaveBeenCalledOnce();
    for (const c of DESKTOP_APP_COMMANDS) expect(isDesktopAppCommand(c)).toBe(true);
    expect([isDesktopAppCommand("arbitrary-ipc"), isDesktopAppCommand("focus-composer")]).toEqual([false, false]);
    expect([shouldRevealWindowForCommand("new-topic"), shouldRevealWindowForCommand("open-settings"), shouldRevealWindowForCommand("save-active")]).toEqual([true, true, false]);
    const closeCtrl = createMainWindowCloseController();
    let fullScreen = false;
    const win = {
      isDestroyed: () => false, isFullScreen: () => fullScreen,
      setFullScreen: vi.fn((f: boolean) => {
        fullScreen = f;
      }),
      hide: vi.fn(), webContents: { reload: vi.fn() },
    };
    const ev = () => ({ preventDefault: vi.fn() });
    const e1 = ev();
    closeCtrl.handleClose(e1, win, false);
    expect([e1.preventDefault.mock.calls.length, win.hide.mock.calls.length]).toEqual([1, 1]);
    fullScreen = true;
    closeCtrl.handleClose(ev(), win, false);
    expect(win.setFullScreen).toHaveBeenCalledWith(false);
    closeCtrl.handleLeaveFullScreen(win, false);
    expect(win.hide).toHaveBeenCalledTimes(2);
    fullScreen = true;
    closeCtrl.handleClose(ev(), win, false);
    closeCtrl.handleFocusOrActivate();
    closeCtrl.handleLeaveFullScreen(win, false);
    expect(win.hide).toHaveBeenCalledTimes(2);
    const eQ = ev();
    closeCtrl.handleClose(eQ, win, true);
    expect(eQ.preventDefault).not.toHaveBeenCalled();
    const [uHide, uCanc, uOk, eNoBg, uNo, uYes] = [ev(), ev(), ev(), ev(), ev(), ev()];
    const [cRel, cCloseNo] = [vi.fn(() => false), vi.fn(() => false)];
    closeCtrl.handleWillPreventUnload(uHide, false, cRel);
    expect([cRel.mock.calls.length, uHide.preventDefault.mock.calls.length]).toEqual([0, 1]);
    closeCtrl.requestReload(win);
    closeCtrl.handleWillPreventUnload(uCanc, false, () => false);
    expect(uCanc.preventDefault).not.toHaveBeenCalled();
    closeCtrl.requestReload(win);
    closeCtrl.handleWillPreventUnload(uOk, false, () => true);
    expect(uOk.preventDefault).toHaveBeenCalledOnce();
    fullScreen = false;
    closeCtrl.handleClose(eNoBg, win, false, false);
    expect([eNoBg.preventDefault.mock.calls.length, win.hide.mock.calls.length]).toEqual([0, 2]);
    closeCtrl.handleWillPreventUnload(uNo, false, cRel, false, cCloseNo);
    expect([cRel.mock.calls.length, cCloseNo.mock.calls.length, uNo.preventDefault.mock.calls.length]).toEqual([0, 1, 0]);
    closeCtrl.handleWillPreventUnload(uYes, false, cRel, false, () => true);
    expect(uYes.preventDefault).toHaveBeenCalledOnce();
    const [onPaste, onSpell, onLink] = [vi.fn(), vi.fn(), vi.fn()];
    const ed = createDesktopContextMenuTemplate(
      {
        isEditable: true, selectionText: "helo", misspelledWord: "helo", dictionarySuggestions: ["hello", "help"],
        editFlags: { canUndo: true, canRedo: false, canCut: true, canCopy: true, canPaste: false, canDelete: true, canSelectAll: true, canEditRichly: true },
      },
      { hasClipboardContent: true, onPaste, onReplaceMisspelling: onSpell },
    );
    expect(ed.map((i) => i.label).filter(Boolean)).toEqual(["hello", "help", "撤销", "重做", "剪切", "复制", "粘贴", "粘贴并匹配样式", "删除", "全选"]);
    ed.find((i) => i.label === "hello")?.click?.({} as never, undefined, {} as never);
    ed.find((i) => i.label === "粘贴")?.click?.({} as never, undefined, {} as never);
    expect(onSpell).toHaveBeenCalledWith("hello");
    expect(onPaste).toHaveBeenCalledOnce();
    expect(createDesktopContextMenuTemplate({ isEditable: true, selectionText: "", editFlags: { canPaste: false, canSelectAll: false } }).find((i) => i.label === "粘贴"))
      .toMatchObject({ role: "paste", label: "粘贴", enabled: false });
    const sel = createDesktopContextMenuTemplate(
      { isEditable: false, selectionText: "选中文字", editFlags: { canCopy: true } },
      { copyLinkUrl: "https://example.com/docs", onCopyLink: onLink },
    );
    expect(sel.map((i) => i.label)).toEqual(["复制", "复制链接"]);
    sel[1]!.click?.({} as never, undefined, {} as never);
    expect(onLink).toHaveBeenCalledWith("https://example.com/docs");
    expect(createDesktopContextMenuTemplate({ isEditable: false, selectionText: "   " })).toEqual([]);
    const shellSrc = fs.readFileSync(path.resolve(import.meta.dirname, "../packages/desktop/src/shell.ts"), "utf8");
    expect(shellSrc).toContain("backgroundColor: resolveWindowBackgroundColor(nativeTheme.shouldUseDarkColors)");
    expect(shellSrc).toMatch(/nativeTheme\.on\("updated",\s*\(\)\s*=>\s*\{[\s\S]*?trayController\.refreshTheme\(\)[\s\S]*?window\.setBackgroundColor\(resolveWindowBackgroundColor\(nativeTheme\.shouldUseDarkColors\)\)[\s\S]*?\}\)/);
    expect((shellSrc.match(/flushPendingBootIntent\(\)/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect(shellSrc).toContain("bootIntentQueue.clear()");
    expect(shellSrc).not.toContain("focus-composer");
  });

  it("handles notification rules/coalescing/soundOverride, Dock badges, and boot intent queue", () => {
    type Shown = {
      title: string;
      body?: string;
      silent: boolean;
      click: () => void;
    };
    vi.useFakeTimers();
    expect([normalizeDesktopNotificationPayload(null), normalizeDesktopNotificationPayload({ title: "   " })]).toEqual([null, null]);
    expect(normalizeDesktopNotificationPayload({
      title: "回复\n完成\t!", body: "整理\r\n文件", topicId: "topic_1", eventId: "evt-1",
      dedupeKey: "topic:topic_1", force: true, soundOverride: true,
    })).toEqual({
      title: "回复 完成 !", body: "整理 文件", topicId: "topic_1", eventId: "evt-1",
      dedupeKey: "topic:topic_1", force: true, soundOverride: true,
    });
    expect(normalizeDesktopNotificationPayload({ title: "Done", topicId: "../bad", eventId: "bad id" })).toEqual({ title: "Done" });
    let focused = true;
    let enabled = true;
    let clock = 10_000;
    const mkNotif = (coalesceMs: number, sound: boolean, onFocusWindow = vi.fn()) => {
      const shown: Shown[] = [];
      const mgr = createDesktopNotifications({
        isSupported: () => true, isWindowFocused: () => focused, getPreferences: () => ({ enabled, sound }),
        coalesceMs, soundCooldownMs: 3_000, now: () => clock,
        showNotification: (p, click) => shown.push({ title: p.title, body: p.body, silent: p.silent, click }),
        onFocusWindow,
      });
      return { shown, mgr, onFocusWindow };
    };
    const { shown, mgr: n1, onFocusWindow } = mkNotif(0, false);
    expect(n1.notify({ title: "回复", body: "主会话", topicId: "t1" })).toBe(false);
    enabled = false;
    expect(n1.notify({ title: "测试通知", body: "就绪", force: true })).toBe(true);
    expect(shown[0]).toMatchObject({ title: "测试通知", silent: true });
    focused = false;
    expect(n1.notify({ title: "回复", topicId: "t1" })).toBe(false);
    enabled = true;
    expect(n1.notify({ title: "回复", body: "主会话", topicId: "t1", eventId: "e-1" })).toBe(true);
    expect(n1.notify({ title: "回复", body: "主会话", topicId: "t1", eventId: "e-1" })).toBe(false);
    shown[1]!.click();
    expect(onFocusWindow).toHaveBeenCalledWith("t1");
    expect(n1.notify({ title: "Kulo", body: "紧急", topicId: "root", eventId: "w-1", soundOverride: true })).toBe(true);
    expect(shown[2]).toMatchObject({ silent: false });
    expect(n1.notify({ title: "Kulo", body: "紧急2", topicId: "root", eventId: "w-2", soundOverride: true })).toBe(true);
    expect(shown[3]).toMatchObject({ silent: true });
    enabled = false;
    clock += 5_000;
    expect(n1.notify({ title: "Kulo", body: "关闭", eventId: "w-3", soundOverride: true })).toBe(false);
    focused = true;
    expect(n1.notify({ title: "Kulo", body: "告警", eventId: "c-1", force: true, soundOverride: true })).toBe(true);
    expect(shown[4]).toMatchObject({ silent: false });
    n1.dispose();
    focused = false;
    enabled = true;
    const { shown: coal, mgr: n2 } = mkNotif(1_000, true);
    n2.notify({ title: "回复", body: "A", topicId: "t1", eventId: "e1", dedupeKey: "topic:t1" });
    vi.advanceTimersByTime(400);
    n2.notify({ title: "确认", body: "A·cmd", topicId: "t1", eventId: "e2", dedupeKey: "topic:t1" });
    expect(coal).toHaveLength(0);
    clock += 1_400;
    vi.advanceTimersByTime(1_000);
    expect(coal[0]).toMatchObject({ title: "确认", body: "A·cmd", silent: false });
    n2.notify({ title: "回复", body: "B", topicId: "t2", eventId: "e3", dedupeKey: "topic:t2" });
    clock += 1_000;
    vi.advanceTimersByTime(1_000);
    expect(coal[1]).toMatchObject({ title: "回复", body: "B", silent: true });
    clock += 3_500;
    n2.notify({ title: "回复", body: "C", topicId: "t3", eventId: "e4", dedupeKey: "topic:t3" });
    vi.advanceTimersByTime(1_000);
    expect(coal[2]).toMatchObject({ title: "回复", body: "C", silent: false });
    n2.dispose();
    expect([0, 3, 12.8, true, false, -1, Number.NaN, "3"].map(normalizeDesktopBadgeCount)).toEqual([0, 3, 12, 1, 0, null, null, null]);
    expect([0, -5, 1, 99, 100].map(formatDockBadgeText)).toEqual(["", "", "1", "99", "99+"]);
    const q = createDesktopIntentQueue();
    const out: DesktopBootIntent[] = [];
    expect([q.hasPending(), q.peek(), q.flush((i) => out.push(i))]).toEqual([false, undefined, false]);
    const rawIntent = { type: "notification-open" as const, topicId: "  topic_safe  " };
    expect(q.enqueue(rawIntent)).toBe(true);
    rawIntent.topicId = "mutated";
    const peeked = q.peek();
    if (peeked?.type === "notification-open") peeked.topicId = "tampered";
    for (const bad of [
      { type: "notification-open", topicId: "" }, { type: "notification-open", topicId: "   " },
      { type: "notification-open", topicId: "../escape" }, { type: "command", command: "focus-composer" },
    ] as unknown as DesktopBootIntent[]) expect(q.enqueue(bad)).toBe(false);
    expect(q.peek()).toEqual({ type: "notification-open", topicId: "topic_safe" });
    expect([q.flush((i) => out.push(i)), q.flush((i) => out.push(i))]).toEqual([true, false]);
    expect(out).toEqual([{ type: "notification-open", topicId: "topic_safe" }]);
    for (let i = 0; i < 25; i++) expect(q.enqueue({ type: "notification-open", topicId: `topic_${i}` })).toBe(true);
    expect(q.enqueue({ type: "command", command: "open-settings" })).toBe(true);
    const failFn = vi.fn(() => {
      throw new Error("renderer crashed");
    });
    expect(() => q.flush(failFn)).toThrow("renderer crashed");
    expect([q.hasPending(), q.flush(failFn)]).toEqual([false, false]);
    q.enqueue({ type: "command", command: "new-topic" });
    q.clear();
    expect(q.hasPending()).toBe(false);
    if (shouldRevealWindowForCommand("new-topic")) q.enqueue({ type: "command", command: "new-topic" });
    if (shouldRevealWindowForCommand("save-active")) q.enqueue({ type: "command", command: "save-active" });
    q.enqueue({ type: "notification-open", topicId: "topic_urgent" });
    const cold: DesktopBootIntent[] = [];
    q.flush((i) => cold.push(i));
    expect(cold).toEqual([{ type: "notification-open", topicId: "topic_urgent" }]);
  });
});
