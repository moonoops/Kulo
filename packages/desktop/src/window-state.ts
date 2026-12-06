import { join } from "node:path";
import { isPlainObject, readSecureJsonFile, writeSecureFileSync } from "./desktop-fs.js";

export interface WindowRect { x: number; y: number; width: number; height: number }
export interface DisplayWorkAreaLike { workArea: WindowRect }
export interface DesktopWindowState { x?: number; y?: number; width: number; height: number; isMaximized: boolean; isFullScreen: boolean }
export type WindowStateEventName =
  | "resize" | "move" | "maximize" | "unmaximize" | "enter-full-screen" | "leave-full-screen" | "close" | "closed";
export interface ManagedWindowForState {
  isDestroyed(): boolean; isVisible(): boolean; isMinimized(): boolean; isMaximized(): boolean; isFullScreen(): boolean;
  getBounds(): WindowRect; getNormalBounds(): WindowRect; show(): void; maximize(): void; setFullScreen(flag: boolean): void;
  on(event: WindowStateEventName, listener: () => void): unknown;
  removeListener(event: WindowStateEventName, listener: () => void): unknown;
}

const DEF_W = 1380, DEF_H = 920, MIN_W = 400, MIN_H = 560;
export const DESKTOP_WINDOW_STATE_FILENAME = "desktop-window-state.json";
export const DEFAULT_WINDOW_WIDTH = DEF_W, DEFAULT_WINDOW_HEIGHT = DEF_H;
export const MIN_WINDOW_WIDTH = MIN_W, MIN_WINDOW_HEIGHT = MIN_H;

const KEYS = new Set(["formatVersion", "x", "y", "width", "height", "isMaximized", "isFullScreen"]);
const NO_MODE = { isMaximized: false, isFullScreen: false }, round = Math.round;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(v, hi));
const clampAxis = (pos: number, o: number, span: number, sz: number) => clamp(pos, round(o), round(Math.max(o, o + span - sz)));
const clampDim = (sz: number, min: number, avail: number) => clamp(round(sz), min, Math.max(min, Math.floor(avail)));
const validCoord = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && Math.abs(v) <= 65_536;
const validDim = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 32_768;
const rectsEq = (a: WindowRect, b: WindowRect) => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
const validArea = (r: WindowRect | undefined): r is WindowRect =>
  Boolean(r && [r.x, r.y, r.width, r.height].every(Number.isFinite) && r.width > 0 && r.height > 0);
const fit = (w: number, h: number, wa?: WindowRect) => ({
  width: wa ? clampDim(w, MIN_W, wa.width) : Math.max(MIN_W, round(w)),
  height: wa ? clampDim(h, MIN_H, wa.height) : Math.max(MIN_H, round(h)),
});

function validateState(raw: Record<string, unknown>, strict: boolean): DesktopWindowState {
  const num = (v: unknown) => (strict ? v : typeof v === "number" ? round(v) : v);
  const w = num(raw.width), h = num(raw.height);
  if (!validDim(w) || !validDim(h)) throw new Error("窗口尺寸参数无效。");
  const hasX = raw.x !== undefined, hasY = raw.y !== undefined;
  const x = hasX ? num(raw.x) : undefined, y = hasY ? num(raw.y) : undefined;
  if (hasX !== hasY || (hasX && (!validCoord(x) || !validCoord(y)))) throw new Error("窗口坐标参数无效。");
  if (strict && (typeof raw.isMaximized !== "boolean" || typeof raw.isFullScreen !== "boolean")) throw new Error("窗口模式内容无效。");
  const fs = Boolean(raw.isFullScreen);
  return {
    ...(hasX ? { x: x as number, y: y as number } : {}),
    width: Math.max(MIN_W, w), height: Math.max(MIN_H, h),
    isMaximized: !fs && Boolean(raw.isMaximized), isFullScreen: fs,
  };
}
const serialize = (s: DesktopWindowState) => `${JSON.stringify({ formatVersion: 1, ...validateState(s as unknown as Record<string, unknown>, false) }, null, 2)}\n`;
function normRect(r: WindowRect | undefined): WindowRect | undefined {
  if (!r || typeof r !== "object") return undefined;
  const x = round(r.x), y = round(r.y), w = round(r.width), h = round(r.height);
  return validCoord(x) && validCoord(y) && validDim(w) && validDim(h) ? { x, y, width: Math.max(MIN_W, w), height: Math.max(MIN_H, h) } : undefined;
}
function overlap(a: WindowRect, b: WindowRect) {
  const w = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const h = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  return { w, h, area: w * h };
}

export function readDesktopWindowStateFile(file: string): DesktopWindowState | undefined {
  return readSecureJsonFile(file, 16 * 1024, "窗口状态文件无效。", (raw) => {
    if (!isPlainObject(raw) || Object.keys(raw).some((k) => !KEYS.has(k))) throw new Error("窗口状态格式无效。");
    if (raw.formatVersion !== 1) throw new Error("窗口状态版本无效。");
    return validateState(raw, true);
  });
}
export function writeDesktopWindowStateFile(file: string, state: DesktopWindowState): void {
  writeSecureFileSync(file, serialize(state), {
    prefix: "desktop-window-state", invalidTarget: "窗口状态保存位置不可用。", writeError: "无法保存窗口状态，请检查数据目录权限。",
  });
}

export function resolveWindowLaunchOptions(
  saved: DesktopWindowState | undefined, displays: readonly DisplayWorkAreaLike[], primary?: DisplayWorkAreaLike,
) {
  const valid = displays.filter((d) => validArea(d.workArea));
  const fb = primary && validArea(primary.workArea) ? primary : valid[0];
  const make = (sz: { width: number; height: number }, isMaximized: boolean, isFullScreen: boolean, xy?: { x: number; y: number }) =>
    ({ ...xy, ...sz, minWidth: MIN_W, minHeight: MIN_H, isMaximized, isFullScreen });
  if (!saved) return make(fit(DEF_W, DEF_H, fb?.workArea), false, false);

  const base = fit(saved.width, saved.height), fs = Boolean(saved.isFullScreen);
  const max = !fs && Boolean(saved.isMaximized), hasXY = saved.x !== undefined && saved.y !== undefined;
  if (!fb) return make(base, max, fs, hasXY ? { x: round(saved.x!), y: round(saved.y!) } : undefined);
  if (!hasXY) return make(fit(base.width, base.height, fb.workArea), max, fs);

  const rect: WindowRect = { x: round(saved.x!), y: round(saved.y!), ...base };
  let bestDisp: DisplayWorkAreaLike | undefined, best = { w: 0, h: 0, area: 0 }, overlaps = 0;
  for (const d of valid) {
    const o = overlap(rect, d.workArea);
    if (o.area > 0) overlaps++;
    if (o.area > best.area) { best = o; bestDisp = d; }
  }
  if (!bestDisp || best.w < Math.min(100, base.width) || best.h < Math.min(60, base.height)) {
    const wa = fb.workArea, sz = fit(base.width, base.height, wa);
    return make(sz, max, fs, { x: round(wa.x + Math.max(0, (wa.width - sz.width) / 2)), y: round(wa.y + Math.max(0, (wa.height - sz.height) / 2)) });
  }
  const wa = bestDisp.workArea, sz = overlaps === 1 ? fit(base.width, base.height, wa) : base;
  let { x, y } = rect;
  if (sz.width < base.width || sz.height < base.height) {
    x = clampAxis(x, wa.x, wa.width, sz.width); y = clampAxis(y, wa.y, wa.height, sz.height);
  } else {
    const barH = Math.min(48, sz.height), bar: WindowRect = { x, y, width: sz.width, height: barH };
    const ok = valid.some(({ workArea: a }) => y >= a.y && overlap(bar, a).w >= Math.min(100, sz.width) && overlap(bar, a).h >= Math.min(24, barH));
    if (!ok) y = clampAxis(y, wa.y, wa.height, barH);
  }
  return make(sz, max, fs, { x, y });
}

type ModeEvent = "maximize" | "unmaximize" | "enter-full-screen" | "leave-full-screen";

function makeTimer() {
  let id: ReturnType<typeof setTimeout> | undefined;
  return {
    clear() { if (id) { clearTimeout(id); id = undefined; } },
    arm(ms: number, fn: () => void) { this.clear(); id = setTimeout(() => { id = undefined; fn(); }, ms); id.unref?.(); },
  };
}

export function createDesktopWindowStateStore(opts: {
  dataDir: string; debounceMs?: number; maximizeRestoreGuardMs?: number; fullscreenRestoreGuardMs?: number; onLog?(msg: string): void;
}) {
  const { dataDir, debounceMs = 250, maximizeRestoreGuardMs: maxGuard = 500, fullscreenRestoreGuardMs: fsGuard = 3_000, onLog } = opts;
  const file = join(dataDir, DESKTOP_WINDOW_STATE_FILENAME);
  const logErr = (p: string, e: unknown) => onLog?.(`${p}${e instanceof Error ? e.message : "未知错误"}`);

  let cur: DesktopWindowState | undefined, lastWritten: string | undefined;
  try { const loaded = readDesktopWindowStateFile(file); if (loaded) { cur = loaded; lastWritten = serialize(loaded); } }
  catch (e) { logErr("读取窗口状态失败，已恢复默认窗口尺寸：", e); }

  let attached: ManagedWindowForState | undefined, unbind: (() => void) | undefined, revealed = false;
  let pending = { ...NO_MODE }, restoring: "none" | "maximize" | "fullscreen" = "none";
  let norm: WindowRect | undefined, fbSize = { width: DEF_W, height: DEF_H };
  const saveT = makeTimer(), restoreT = makeTimer();
  const clearRestore = () => { restoring = "none"; restoreT.clear(); };
  const canCapture = (w: ManagedWindowForState) => revealed && !w.isDestroyed() && w.isVisible() && !w.isMinimized();

  function persist() {
    if (!cur) return;
    let key: string;
    try { key = serialize(cur); } catch (e) { logErr("窗口状态无效，已跳过保存：", e); return; }
    if (key === lastWritten) return;
    try { writeDesktopWindowStateFile(file, cur); lastWritten = key; } catch (e) { logErr("保存窗口状态失败：", e); }
  }
  function capture(w: ManagedWindowForState, save: boolean, hint?: ModeEvent) {
    if (!canCapture(w)) return;
    const fs = hint === "enter-full-screen" ? true : hint === "leave-full-screen" ? false : w.isFullScreen();
    const max = !fs && (hint === "maximize" ? true : hint === "unmaximize" ? false : w.isMaximized());
    const bounds = normRect(w.getBounds()), reported = normRect(w.getNormalBounds());
    if (!fs && !max) norm = reported ?? bounds ?? norm;
    else if (reported && (!bounds || !rectsEq(reported, bounds))) norm = reported;
    cur = { ...(norm ? { x: norm.x, y: norm.y } : {}), ...fit(norm?.width ?? fbSize.width, norm?.height ?? fbSize.height), isMaximized: max, isFullScreen: fs };
    if (save) persist();
  }
  function detach() {
    saveT.clear(); clearRestore();
    const fn = unbind; unbind = undefined; attached = undefined; revealed = false; pending = { ...NO_MODE };
    fn?.();
  }
  function flush() {
    saveT.clear();
    if (attached && restoring === "none" && canCapture(attached)) capture(attached, false);
    persist();
  }

  return {
    get: () => (cur ? { ...cur } : undefined),
    resolveLaunchOptions: (d: readonly DisplayWorkAreaLike[], p?: DisplayWorkAreaLike) => resolveWindowLaunchOptions(cur, d, p),
    attach(w: ManagedWindowForState, launch: ReturnType<typeof resolveWindowLaunchOptions>) {
      detach(); attached = w;
      pending = { isMaximized: !launch.isFullScreen && launch.isMaximized, isFullScreen: launch.isFullScreen };
      fbSize = fit(launch.width, launch.height);
      norm = launch.x !== undefined && launch.y !== undefined ? { x: round(launch.x), y: round(launch.y), ...fbSize } : undefined;
      const sched = () => {
        if (w === attached && revealed && restoring === "none") saveT.arm(debounceMs, () => { if (w === attached && restoring === "none") capture(w, true); });
      };
      const onMode = (ev: ModeEvent) => () => {
        if (w !== attached || !revealed) return;
        if (restoring === "fullscreen") { if (ev !== "enter-full-screen" && ev !== "leave-full-screen") return; clearRestore(); }
        else if (restoring === "maximize") clearRestore();
        saveT.clear(); capture(w, true, ev);
      };
      const binds: Array<readonly [WindowStateEventName, () => void]> = [
        ["resize", sched], ["move", sched], ["maximize", onMode("maximize")], ["unmaximize", onMode("unmaximize")],
        ["enter-full-screen", onMode("enter-full-screen")], ["leave-full-screen", onMode("leave-full-screen")],
        ["close", () => { if (w === attached) flush(); }], ["closed", () => { if (w === attached) detach(); }],
      ];
      for (const [ev, fn] of binds) w.on(ev, fn);
      unbind = () => { if (!w.isDestroyed()) for (const [ev, fn] of binds) w.removeListener(ev, fn); };
      return () => { if (w === attached) detach(); };
    },
    reveal(w: ManagedWindowForState) {
      if (w.isDestroyed()) return;
      if (w !== attached || revealed) { w.show(); return; }
      revealed = true;
      const { isFullScreen: fs, isMaximized: max } = pending; pending = { ...NO_MODE };
      if (!fs && !max) { w.show(); capture(w, false); return; }
      const mode = fs ? "fullscreen" : "maximize";
      restoring = mode;
      restoreT.arm(fs ? fsGuard : maxGuard, () => { if (restoring === mode) restoring = "none"; });
      w.show();
      if (fs) w.setFullScreen(true); else w.maximize();
      if (restoring === mode && !w.isDestroyed() && (fs ? w.isFullScreen() : w.isMaximized())) {
        clearRestore(); capture(w, true, fs ? "enter-full-screen" : "maximize");
      }
    },
    flush, detach,
  };
}
