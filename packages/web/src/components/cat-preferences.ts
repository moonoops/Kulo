import { useSyncExternalStore } from "react";
import { isCatAppearance, resolveCanonicalAvatarId, type CatAppearance } from "./cat-catalog";

export const CAT_PREFERENCES_STORAGE_KEY = "kulo:cat-companion";
export interface CatPreferences { appearance: CatAppearance; animated: boolean }
export interface CatPreferencesSnapshot extends CatPreferences { error: "read" | "save" | null }

const DEFAULT_PREFS: CatPreferences = { appearance: "auto", animated: true };
const SERVER_SNAP: CatPreferencesSnapshot = { ...DEFAULT_PREFS, error: null };
const listeners = new Set<() => void>();
let cached: CatPreferencesSnapshot | undefined;
const emit = (next: CatPreferencesSnapshot) => {
  cached = next;
  listeners.forEach((fn) => fn());
};

export function parseCatPreferences(raw: unknown): CatPreferences {
  let value = raw;
  if (typeof raw === "string") {
    try { value = JSON.parse(raw) as unknown; } catch { return { ...DEFAULT_PREFS }; }
  }
  const o = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const rawAppearance = typeof o.appearance === "string" ? resolveCanonicalAvatarId(o.appearance) : o.appearance;
  return { appearance: isCatAppearance(rawAppearance) ? rawAppearance : "auto", animated: typeof o.animated === "boolean" ? o.animated : true };
}
export function getCatPreferences(): CatPreferencesSnapshot {
  if (cached) return cached;
  try { return (cached = { ...parseCatPreferences(typeof localStorage === "undefined" ? null : localStorage.getItem(CAT_PREFERENCES_STORAGE_KEY)), error: null }); }
  catch { return (cached = { ...DEFAULT_PREFS, error: "read" }); }
}
export function saveCatPreferences(patch: Partial<CatPreferences>): boolean {
  const cur = getCatPreferences();
  const rawNext = patch.appearance !== undefined ? resolveCanonicalAvatarId(patch.appearance) : cur.appearance;
  const next: CatPreferences = { appearance: rawNext as CatAppearance, animated: patch.animated ?? cur.animated };
  if (!isCatAppearance(next.appearance) || typeof next.animated !== "boolean") throw new TypeError("Invalid cat preference");
  try { localStorage.setItem(CAT_PREFERENCES_STORAGE_KEY, JSON.stringify(next)); }
  catch {
    emit({ ...cur, error: "save" });
    return false;
  }
  emit({ ...next, error: null });
  return true;
}
function onStorage(e: StorageEvent): void {
  if (e.key === CAT_PREFERENCES_STORAGE_KEY || e.key === null) emit({ ...parseCatPreferences(e.key === null ? null : e.newValue), error: null });
}
export function subscribeCatPreferences(fn: () => void): () => void {
  if (!listeners.size && typeof window !== "undefined") window.addEventListener("storage", onStorage);
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
    if (!listeners.size && typeof window !== "undefined") window.removeEventListener("storage", onStorage);
  };
}
export const useCatPreferences = (): CatPreferencesSnapshot => useSyncExternalStore(subscribeCatPreferences, getCatPreferences, () => SERVER_SNAP);
