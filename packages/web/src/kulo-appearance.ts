/** Persisted appearance preferences shared by the workbench and its Portals. */
import { useCallback, useLayoutEffect, useSyncExternalStore } from "react";
import { APPEARANCE_COLOR_TOKENS, appearanceCustomizationVariables, validateAppearanceCustomization, type AppearanceCustomization } from "@kulo/protocol";
import { PRESET_CONTROL_VARS, DEFAULT_PRESET, isAppearancePreset, presetVariables, type AppearancePresetId } from "./appearance-presets";
import "./appearance-customization.css";

export type KuloModePreference = "system" | "light" | "dark";
export interface KuloAppearance {
  mode: KuloModePreference;
  preset?: AppearancePresetId;
  chatFontSize: number;
  customization?: AppearanceCustomization;
}

export const CHAT_FONT_SIZE = { min: 12, max: 20, default: 14 } as const;
export const CHAT_FONT_SIZE_OPTIONS = [{ value: 13, label: "小" }, { value: 14, label: "中" }, { value: 17, label: "大" }, { value: 20, label: "超大" }] as const;

const STORAGE_KEY = "kulo:appearance";
const DEFAULT_APPEARANCE: KuloAppearance = { mode: "dark", chatFontSize: CHAT_FONT_SIZE.default };
const OWNED_VARS = [...PRESET_CONTROL_VARS, ...Object.values(APPEARANCE_COLOR_TOKENS), "--kulo-ui-font", "--kulo-chat-font", "--kulo-code-font", "--font-sans", "--font-mono"];
const isMode = (v: unknown): v is KuloModePreference => v === "light" || v === "dark" || v === "system";

function parseChatFontSize(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < CHAT_FONT_SIZE.min || value > CHAT_FONT_SIZE.max) return CHAT_FONT_SIZE.default;
  return CHAT_FONT_SIZE_OPTIONS.reduce<number>((best, o) => (Math.abs(o.value - value) < Math.abs(best - value) ? o.value : best), CHAT_FONT_SIZE.default);
}

export function parseAppearance(raw: unknown): KuloAppearance {
  if (isMode(raw)) return { ...DEFAULT_APPEARANCE, mode: raw };
  let value: unknown = raw;
  if (typeof raw === "string") {
    try { value = JSON.parse(raw); } catch { value = undefined; }
  }
  const item = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  return {
    mode: isMode(item.mode) ? item.mode : DEFAULT_APPEARANCE.mode,
    ...(isAppearancePreset(item.preset) ? { preset: item.preset } : {}),
    chatFontSize: parseChatFontSize(item.chatFontSize),
    ...(item.customization != null ? { customization: validateAppearanceCustomization(item.customization) } : {}),
  };
}

const systemPrefersDark = () => typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches === true;
export const resolveMode = (mode: KuloModePreference, sysDark: boolean): "light" | "dark" => (mode === "system" ? (sysDark ? "dark" : "light") : mode);

interface StoreSnap { appearance: KuloAppearance; preview: { owner: symbol; customization: AppearanceCustomization; mode?: "light" | "dark" } | null; error: string | null }
const SERVER_SNAP: StoreSnap = { appearance: DEFAULT_APPEARANCE, preview: null, error: null };
let snap: StoreSnap | null = null;
const listeners = new Set<() => void>();

function readSnap(read: () => string | null): StoreSnap {
  try {
    const raw = read();
    return { appearance: raw ? parseAppearance(raw) : DEFAULT_APPEARANCE, preview: null, error: null };
  } catch (cause) {
    return { appearance: DEFAULT_APPEARANCE, preview: null, error: cause instanceof Error ? cause.message : "无法读取外观偏好。" };
  }
}
const getSnap = (): StoreSnap => (snap ??= readSnap(() => (typeof localStorage === "undefined" ? null : localStorage.getItem(STORAGE_KEY))));
function commit(next: StoreSnap): void {
  snap = next;
  listeners.forEach((fn) => fn());
}
function writeAppearance(next: KuloAppearance, failure: "throw" | "inline" = "throw"): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch (cause) {
    const error = "无法保存外观偏好，请检查浏览器存储权限。";
    commit({ ...getSnap(), error });
    if (failure === "inline") return;
    throw new Error(error, { cause });
  }
  commit({ appearance: next, preview: null, error: null });
}

export function setAppearanceTheme(preset: AppearancePresetId | "personal", mode: KuloModePreference): void {
  const current = getSnap().appearance;
  const personal = preset === "personal";
  if (!isMode(mode) || (personal ? !current.customization : !isAppearancePreset(preset))) {
    throw new TypeError("Invalid appearance theme");
  }
  const next = { ...current, mode };
  if (!personal) next.preset = preset;
  // Keep the saved personal palette and fonts available when selecting a built-in theme.
  if (current.customization) next.customization = { ...current.customization, useDefaultColors: !personal };
  writeAppearance(next, "inline");
}

export const getAppearanceCustomization = (): AppearanceCustomization | null => {
  const custom = getSnap().appearance.customization;
  return custom ? validateAppearanceCustomization(custom) : null;
};
export function setAppearanceCustomization(value: AppearanceCustomization | null): void {
  const next = { ...getSnap().appearance };
  if (value === null) delete next.customization;
  else next.customization = validateAppearanceCustomization(value);
  writeAppearance(next);
}
export function saveAppearanceCustomizationProposal(value: AppearanceCustomization, expectedCurrent: AppearanceCustomization | null): void {
  const next = validateAppearanceCustomization(value);
  const current = getAppearanceCustomization();
  if (JSON.stringify(current) === JSON.stringify(next)) return;
  if (JSON.stringify(current) !== JSON.stringify(expectedCurrent)) throw new Error("外观已在其他操作中修改，请重新生成方案后应用。");
  setAppearanceCustomization(next);
}
export const resetAppearanceCustomization = () => setAppearanceCustomization(null);
export function previewAppearanceCustomization(value: AppearanceCustomization, mode?: "light" | "dark"): () => void {
  const owner = Symbol("appearance-preview");
  commit({ ...getSnap(), preview: { owner, customization: validateAppearanceCustomization(value), mode } });
  return () => {
    const cur = getSnap();
    if (cur.preview?.owner === owner) commit({ ...cur, preview: null });
  };
}
export function applyAppearanceCustomizationToRoot(
  value: AppearanceCustomization | null, mode: "light" | "dark", root: HTMLElement, preset?: AppearancePresetId,
): void {
  const vars = {
    ...(preset && (!value || value.useDefaultColors) ? presetVariables(preset, mode) : {}),
    ...(value ? appearanceCustomizationVariables(value, mode) : {}),
  };
  for (const prop of OWNED_VARS) {
    if (vars[prop]) root.style.setProperty(prop, vars[prop]);
    else root.style.removeProperty(prop);
  }
  if (value) {
    root.style.setProperty("--font-sans", vars["--kulo-ui-font"]!);
    root.style.setProperty("--font-mono", vars["--kulo-code-font"]!);
    root.dataset.customAppearance = "true";
  } else delete root.dataset.customAppearance;
}
function onStorage(event: StorageEvent): void {
  if (event.key === STORAGE_KEY || event.key === null) commit(readSnap(() => (event.key !== null ? event.newValue : null)));
}

const subscribe = (fn: () => void) => {
  if (!listeners.size && typeof window !== "undefined") window.addEventListener("storage", onStorage);
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
    if (!listeners.size && typeof window !== "undefined") window.removeEventListener("storage", onStorage);
  };
};
function subscribeSystemDark(fn: () => void) {
  if (typeof window === "undefined" || !window.matchMedia) return () => {};
  const mql = window.matchMedia("(prefers-color-scheme: dark)");
  mql.addEventListener("change", fn);
  return () => mql.removeEventListener("change", fn);
}

export function useResolvedAppearanceMode(): "light" | "dark" {
  const { appearance, preview } = useSyncExternalStore(subscribe, getSnap, () => SERVER_SNAP);
  const sysDark = useSyncExternalStore(subscribeSystemDark, systemPrefersDark, () => true);
  return preview?.mode ?? resolveMode(appearance.mode, sysDark);
}

export function useKuloAppearance() {
  const { appearance, preview, error } = useSyncExternalStore(subscribe, getSnap, () => SERVER_SNAP);
  const sysDark = useSyncExternalStore(subscribeSystemDark, systemPrefersDark, () => true);
  const setMode = useCallback((mode: KuloModePreference) => writeAppearance({ ...getSnap().appearance, mode }), []);
  const setChatFontSize = useCallback((size: number) => writeAppearance({ ...getSnap().appearance, chatFontSize: parseChatFontSize(size) }), []);
  const resolved = preview?.mode ?? resolveMode(appearance.mode, sysDark);
  const preset = appearance.preset ?? DEFAULT_PRESET;
  const effectiveCustomization = preview?.customization ?? appearance.customization ?? null;

  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = resolved;
    root.classList.toggle("dark", resolved === "dark");
    root.classList.toggle("light", resolved === "light");
    applyAppearanceCustomizationToRoot(effectiveCustomization, resolved, root, preset);
    root.style.setProperty("--kulo-chat-font-size", `${appearance.chatFontSize}px`);
  }, [resolved, preset, effectiveCustomization, appearance.chatFontSize]);

  return {
    ...appearance, preset, sysDark, resolved, setMode, setTheme: setAppearanceTheme, setChatFontSize,
    customization: appearance.customization ?? null, effectiveCustomization,
    setCustomization: setAppearanceCustomization, resetCustomization: resetAppearanceCustomization,
    isPreviewingCustomization: preview !== null, appearanceError: error,
  };
}
