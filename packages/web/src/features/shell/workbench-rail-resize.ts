export const SETTINGS_RAIL_WIDTH_STORAGE_KEY = "kulo:settings-rail-width";
export const SETTINGS_RAIL_MIN_WIDTH = 320;
export const SETTINGS_RAIL_MAX_WIDTH = 912;
export const RESIZE_KEYBOARD_STEP = 24;
export const RESIZE_KEYBOARD_LARGE_STEP = 64;
export interface RailWidthBounds { min: number; max: number }

export function clampRailWidth(width: number, bounds: RailWidthBounds): number {
  const min = Math.round(bounds.min);
  return Math.min(Math.max(min, Math.round(bounds.max)), Math.max(min, Math.round(width)));
}
export const parseRailWidthPreference = (raw: unknown, min = SETTINGS_RAIL_MIN_WIDTH, max = SETTINGS_RAIL_MAX_WIDTH): number | null =>
  typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? clampRailWidth(raw, { min, max }) : null;
export function readSettingsRailWidth(): number | null {
  try {
    const raw = localStorage.getItem(SETTINGS_RAIL_WIDTH_STORAGE_KEY);
    return raw === null ? null : parseRailWidthPreference(JSON.parse(raw));
  } catch { return null; }
}
export function writeSettingsRailWidth(width: number | null): void {
  try {
    const normalized = width === null ? null : parseRailWidthPreference(width);
    if (normalized === null) localStorage.removeItem(SETTINGS_RAIL_WIDTH_STORAGE_KEY);
    else localStorage.setItem(SETTINGS_RAIL_WIDTH_STORAGE_KEY, JSON.stringify(normalized));
  } catch { /* ignore */ }
}
export function computeRightRailBounds({ workbenchWidth, leftVisible, minWidth = SETTINGS_RAIL_MIN_WIDTH, maxWidth = SETTINGS_RAIL_MAX_WIDTH, minMainWidth = 360 }: {
  workbenchWidth: number; leftVisible: boolean; minWidth?: number; maxWidth?: number; minMainWidth?: number;
}): RailWidthBounds {
  const min = Math.round(minWidth);
  const available = Math.max(0, workbenchWidth - (30 + (leftVisible ? 258 : 0)));
  return { min, max: Math.max(min, Math.min(Math.max(min, Math.round(maxWidth)), Math.floor(available - minMainWidth))) };
}
export const defaultSettingsRailWidth = (workbenchWidth: number, bounds: RailWidthBounds): number =>
  clampRailWidth(Math.min(400, Math.max(340, Math.round(workbenchWidth * 0.28))), bounds);
export function stepRailWidth(currentWidth: number, key: string, shiftKey: boolean, bounds: RailWidthBounds, rtl = false): number | "reset" | null {
  const delta = (shiftKey ? RESIZE_KEYBOARD_LARGE_STEP : RESIZE_KEYBOARD_STEP) * (rtl ? -1 : 1);
  if (key === "ArrowLeft") return clampRailWidth(currentWidth + delta, bounds);
  if (key === "ArrowRight") return clampRailWidth(currentWidth - delta, bounds);
  if (key === "Home") return rtl ? bounds.min : bounds.max;
  if (key === "End") return rtl ? bounds.max : bounds.min;
  return key === "Enter" ? "reset" : null;
}
