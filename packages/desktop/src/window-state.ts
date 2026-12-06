import path from "node:path";
import { isPlainObject, readSecureJsonFile, writeSecureFileSync } from "./desktop-fs.js";

export interface WindowRect { x: number; y: number; width: number; height: number }
export interface DisplayWorkAreaLike { workArea: WindowRect }
export interface DesktopWindowState { x?: number; y?: number; width: number; height: number; isMaximized: boolean; isFullScreen: boolean }
export interface DesktopWindowLaunchOptions extends DesktopWindowState { minWidth: number; minHeight: number }
export type WindowStateEventName =
  | "resize" | "move" | "maximize" | "unmaximize" | "enter-full-screen" | "leave-full-screen" | "close" | "closed";

export interface ManagedWindowForState {
  isDestroyed(): boolean; isVisible(): boolean; isMinimized(): boolean; isMaximized(): boolean; isFullScreen(): boolean;
  getBounds(): WindowRect; getNormalBounds(): WindowRect; show(): void; maximize(): void; setFullScreen(flag: boolean): void;
  on(event: WindowStateEventName, listener: () => void): unknown;
  removeListener(event: WindowStateEventName, listener: () => void): unknown;
}

export const DESKTOP_WINDOW_STATE_FILENAME = "desktop-window-state.json";
export const DEFAULT_WINDOW_WIDTH = 1380;
export const DEFAULT_WINDOW_HEIGHT = 920;
export const MIN_WINDOW_WIDTH = 400;
export const MIN_WINDOW_HEIGHT = 560;

const ALLOWED_KEYS = new Set(["formatVersion", "x", "y", "width", "height", "isMaximized", "isFullScreen"]);
const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(v, max));
const clampSize = (sz: number, min: number, avail: number) => clamp(Math.round(sz), min, Math.max(min, Math.floor(avail)));
const validCoord = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && Math.abs(v) <= 65_536;
const validDim = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 32_768;
const rectsEqual = (a: WindowRect, b: WindowRect) => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
const validWorkArea = (r: WindowRect | undefined): r is WindowRect =>
  Boolean(r && [r.x, r.y, r.width, r.height].every(Number.isFinite) && r.width > 0 && r.height > 0);
const fitSize = (w: number, h: number, wa?: WindowRect) => ({
  width: wa ? clampSize(w, MIN_WINDOW_WIDTH, wa.width) : Math.max(MIN_WINDOW_WIDTH, Math.round(w)),
  height: wa ? clampSize(h, MIN_WINDOW_HEIGHT, wa.height) : Math.max(MIN_WINDOW_HEIGHT, Math.round(h)),
});

function validateAndNormalize(raw: Record<string, unknown>, strict: boolean): DesktopWindowState {
  const num = (v: unknown) => (strict ? v : typeof v === "number" ? Math.round(v) : v);
  const w = num(raw.width), h = num(raw.height);
  if (!validDim(w) || !validDim(h)) throw new Error("窗口尺寸参数无效。");
  const hasX = raw.x !== undefined, hasY = raw.y !== undefined;
  const x = hasX ? num(raw.x) : undefined, y = hasY ? num(raw.y) : undefined;
  if (hasX !== hasY || (hasX && (!validCoord(x) || !validCoord(y)))) throw new Error("窗口坐标参数无效。");
  if (strict && (typeof raw.isMaximized !== "boolean" || typeof raw.isFullScreen !== "boolean")) throw new Error("窗口模式内容无效。");
  const isFullScreen = Boolean(raw.isFullScreen);
  return {
    ...(hasX ? { x: x as number, y: y as number } : {}),
    width: Math.max(MIN_WINDOW_WIDTH, w), height: Math.max(MIN_WINDOW_HEIGHT, h),
    isMaximized: isFullScreen ? false : Boolean(raw.isMaximized), isFullScreen,
  };
}

const serializeState = (s: DesktopWindowState) =>
  `${JSON.stringify({ formatVersion: 1, ...validateAndNormalize(s as unknown as Record<string, unknown>, false) }, null, 2)}\n`;

function normalizeRect(r: WindowRect | undefined): WindowRect | undefined {
  if (!r || typeof r !== "object") return undefined;
  const x = Math.round(r.x), y = Math.round(r.y), w = Math.round(r.width), h = Math.round(r.height);
  return validCoord(x) && validCoord(y) && validDim(w) && validDim(h)
    ? { x, y, width: Math.max(MIN_WINDOW_WIDTH, w), height: Math.max(MIN_WINDOW_HEIGHT, h) } : undefined;
}

function intersect(a: WindowRect, b: WindowRect) {
  const width = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const height = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  return { width, height, area: width * height };
}

function titlebarReachable(rect: WindowRect, displays: readonly DisplayWorkAreaLike[]): boolean {
  const barH = Math.min(48, rect.height), bar: WindowRect = { ...rect, height: barH };
  const minW = Math.min(100, rect.width), minH = Math.min(24, barH);
  return displays.some(({ workArea }) => {
    if (rect.y < workArea.y) return false;
    const o = intersect(bar, workArea);
    return o.width >= minW && o.height >= minH;
  });
}

export function readDesktopWindowStateFile(file: string): DesktopWindowState | undefined {
  return readSecureJsonFile(file, 16 * 1024, "窗口状态文件无效。", (raw) => {
    if (!isPlainObject(raw) || Object.keys(raw).some((k) => !ALLOWED_KEYS.has(k))) throw new Error("窗口状态格式无效。");
    if (raw.formatVersion !== 1) throw new Error("窗口状态版本无效。");
    return validateAndNormalize(raw, true);
  });
}

export function writeDesktopWindowStateFile(file: string, state: DesktopWindowState): void {
  writeSecureFileSync(file, serializeState(state), {
    prefix: "desktop-window-state", invalidTarget: "窗口状态保存位置不可用。", writeError: "无法保存窗口状态，请检查数据目录权限。",
  });
}

export function resolveWindowLaunchOptions(
  saved: DesktopWindowState | undefined, displays: readonly DisplayWorkAreaLike[], primaryDisplay?: DisplayWorkAreaLike,
): DesktopWindowLaunchOptions {
  const valid = displays.filter((d) => validWorkArea(d.workArea));
  const fallback = primaryDisplay && validWorkArea(primaryDisplay.workArea) ? primaryDisplay : valid[0];
  const make = (size: { width: number; height: number }, isMaximized: boolean, isFullScreen: boolean, coords?: { x: number; y: number }): DesktopWindowLaunchOptions =>
    ({ ...coords, ...size, minWidth: MIN_WINDOW_WIDTH, minHeight: MIN_WINDOW_HEIGHT, isMaximized, isFullScreen });
  if (!saved) return make(fitSize(DEFAULT_WINDOW_WIDTH, DEFAULT_WINDOW_HEIGHT, fallback?.workArea), false, false);

  const base = fitSize(saved.width, saved.height);
  const isFullScreen = Boolean(saved.isFullScreen), isMaximized = !isFullScreen && Boolean(saved.isMaximized);
  const hasCoords = saved.x !== undefined && saved.y !== undefined;
  if (!fallback) return make(base, isMaximized, isFullScreen, hasCoords ? { x: Math.round(saved.x!), y: Math.round(saved.y!) } : undefined);
  if (!hasCoords) return make(fitSize(base.width, base.height, fallback.workArea), isMaximized, isFullScreen);

  const rect: WindowRect = { x: Math.round(saved.x!), y: Math.round(saved.y!), ...base };
  let bestDisplay: DisplayWorkAreaLike | undefined, best = { width: 0, height: 0, area: 0 }, overlaps = 0;
  for (const d of valid) {
    const o = intersect(rect, d.workArea);
    if (o.area > 0) overlaps++;
    if (o.area > best.area) { best = o; bestDisplay = d; }
  }
  if (!bestDisplay || best.width < Math.min(100, base.width) || best.height < Math.min(60, base.height)) {
    const wa = fallback.workArea, sz = fitSize(base.width, base.height, wa);
    return make(sz, isMaximized, isFullScreen, {
      x: Math.round(wa.x + Math.max(0, (wa.width - sz.width) / 2)),
      y: Math.round(wa.y + Math.max(0, (wa.height - sz.height) / 2)),
    });
  }
  const wa = bestDisplay.workArea, sz = overlaps === 1 ? fitSize(base.width, base.height, wa) : base;
  let { x, y } = rect;
  if (sz.width < base.width || sz.height < base.height) {
    x = clamp(x, Math.round(wa.x), Math.round(Math.max(wa.x, wa.x + wa.width - sz.width)));
    y = clamp(y, Math.round(wa.y), Math.round(Math.max(wa.y, wa.y + wa.height - sz.height)));
  } else if (!titlebarReachable({ x, y, ...sz }, valid)) {
    y = clamp(y, Math.round(wa.y), Math.round(Math.max(wa.y, wa.y + wa.height - Math.min(48, sz.height))));
  }
  return make(sz, isMaximized, isFullScreen, { x, y });
}

export interface DesktopWindowStateStore {
  get(): DesktopWindowState | undefined;
  resolveLaunchOptions(displays: readonly DisplayWorkAreaLike[], primary?: DisplayWorkAreaLike): DesktopWindowLaunchOptions;
  attach(win: ManagedWindowForState, launch: DesktopWindowLaunchOptions): () => void;
  reveal(win: ManagedWindowForState): void;
  flush(): void;
  detach(): void;
}

type ModeEvent = "maximize" | "unmaximize" | "enter-full-screen" | "leave-full-screen";

export function createDesktopWindowStateStore(opts: {
  dataDir: string; debounceMs?: number; maximizeRestoreGuardMs?: number; fullscreenRestoreGuardMs?: number; onLog?(msg: string): void;
}): DesktopWindowStateStore {
  const file = path.join(opts.dataDir, DESKTOP_WINDOW_STATE_FILENAME);
  const debounceMs = opts.debounceMs ?? 250, maxGuard = opts.maximizeRestoreGuardMs ?? 500, fsGuard = opts.fullscreenRestoreGuardMs ?? 3_000;
  const logErr = (p: string, e: unknown) => opts.onLog?.(`${p}${e instanceof Error ? e.message : "未知错误"}`);

  let current: DesktopWindowState | undefined, lastWritten: string | undefined;
  try { const loaded = readDesktopWindowStateFile(file); if (loaded) { current = loaded; lastWritten = serializeState(loaded); } }
  catch (e) { logErr("读取窗口状态失败，已恢复默认窗口尺寸：", e); }

  let attached: ManagedWindowForState | undefined, unbind: (() => void) | undefined;
  let revealed = false, pending = { isMaximized: false, isFullScreen: false };
  let restoring: "none" | "maximize" | "fullscreen" = "none";
  let restoreTimer: ReturnType<typeof setTimeout> | undefined, saveTimer: ReturnType<typeof setTimeout> | undefined;
  let normalBounds: WindowRect | undefined, fallbackSize = { width: DEFAULT_WINDOW_WIDTH, height: DEFAULT_WINDOW_HEIGHT };

  const clearSave = () => { if (saveTimer) { clearTimeout(saveTimer); saveTimer = undefined; } };
  const clearRestore = () => { restoring = "none"; if (restoreTimer) { clearTimeout(restoreTimer); restoreTimer = undefined; } };
  const canCapture = (w: ManagedWindowForState) => revealed && !w.isDestroyed() && w.isVisible() && !w.isMinimized();

  function persist(): void {
    if (!current) return;
    let key: string;
    try { key = serializeState(current); } catch (e) { logErr("窗口状态无效，已跳过保存：", e); return; }
    if (key === lastWritten) return;
    try { writeDesktopWindowStateFile(file, current); lastWritten = key; } catch (e) { logErr("保存窗口状态失败：", e); }
  }

  function capture(win: ManagedWindowForState, shouldPersist: boolean, hint?: ModeEvent): void {
    if (!canCapture(win)) return;
    const isFullScreen = hint === "enter-full-screen" ? true : hint === "leave-full-screen" ? false : win.isFullScreen();
    const isMaximized = isFullScreen ? false : hint === "maximize" ? true : hint === "unmaximize" ? false : win.isMaximized();
    const bounds = normalizeRect(win.getBounds()), reported = normalizeRect(win.getNormalBounds());
    if (!isFullScreen && !isMaximized) normalBounds = reported ?? bounds ?? normalBounds;
    else if (reported && (!bounds || !rectsEqual(reported, bounds))) normalBounds = reported;
    current = {
      ...(normalBounds ? { x: normalBounds.x, y: normalBounds.y } : {}),
      ...fitSize(normalBounds?.width ?? fallbackSize.width, normalBounds?.height ?? fallbackSize.height),
      isMaximized, isFullScreen,
    };
    if (shouldPersist) persist();
  }

  function detach(): void {
    clearSave(); clearRestore();
    const fn = unbind; unbind = undefined; attached = undefined; revealed = false;
    pending = { isMaximized: false, isFullScreen: false };
    fn?.();
  }

  function flush(): void {
    clearSave();
    if (attached && restoring === "none" && canCapture(attached)) capture(attached, false);
    persist();
  }

  return {
    get: () => (current ? { ...current } : undefined),
    resolveLaunchOptions: (d, p) => resolveWindowLaunchOptions(current, d, p),
    attach(win, launch) {
      detach();
      attached = win;
      pending = { isMaximized: !launch.isFullScreen && launch.isMaximized, isFullScreen: launch.isFullScreen };
      fallbackSize = fitSize(launch.width, launch.height);
      normalBounds = launch.x !== undefined && launch.y !== undefined ? { x: Math.round(launch.x), y: Math.round(launch.y), ...fallbackSize } : undefined;
      const schedule = () => {
        if (win !== attached || !revealed || restoring !== "none") return;
        clearSave();
        saveTimer = setTimeout(() => { saveTimer = undefined; if (win === attached && restoring === "none") capture(win, true); }, debounceMs);
        saveTimer.unref?.();
      };
      const onMode = (ev: ModeEvent) => () => {
        if (win !== attached || !revealed) return;
        if (restoring === "fullscreen") { if (ev !== "enter-full-screen" && ev !== "leave-full-screen") return; clearRestore(); }
        else if (restoring === "maximize") clearRestore();
        clearSave(); capture(win, true, ev);
      };
      const bindings: Array<readonly [WindowStateEventName, () => void]> = [
        ["resize", schedule], ["move", schedule], ["maximize", onMode("maximize")], ["unmaximize", onMode("unmaximize")],
        ["enter-full-screen", onMode("enter-full-screen")], ["leave-full-screen", onMode("leave-full-screen")],
        ["close", () => { if (win === attached) flush(); }], ["closed", () => { if (win === attached) detach(); }],
      ];
      for (const [ev, fn] of bindings) win.on(ev, fn);
      unbind = () => { if (!win.isDestroyed()) for (const [ev, fn] of bindings) win.removeListener(ev, fn); };
      return () => { if (win === attached) detach(); };
    },
    reveal(win) {
      if (win.isDestroyed()) return;
      if (win !== attached || revealed) { win.show(); return; }
      revealed = true;
      const { isFullScreen, isMaximized } = pending;
      pending = { isMaximized: false, isFullScreen: false };
      if (!isFullScreen && !isMaximized) { win.show(); capture(win, false); return; }
      const mode = isFullScreen ? "fullscreen" : "maximize";
      clearRestore(); restoring = mode;
      restoreTimer = setTimeout(() => { restoreTimer = undefined; if (restoring === mode) restoring = "none"; }, isFullScreen ? fsGuard : maxGuard);
      restoreTimer.unref?.();
      win.show();
      if (isFullScreen) win.setFullScreen(true); else win.maximize();
      if (restoring === mode && !win.isDestroyed() && (isFullScreen ? win.isFullScreen() : win.isMaximized())) {
        clearRestore(); capture(win, true, isFullScreen ? "enter-full-screen" : "maximize");
      }
    },
    flush, detach,
  };
}
