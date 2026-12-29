/** Persisted chat display preferences (document vs adaptive bubble mode & left/right bubble tints). */
import { useCallback, useLayoutEffect, useSyncExternalStore } from "react";
import type { AppearanceCustomization } from "@kulo/protocol";
import { DEFAULT_PRESET, themeBubbles, type AppearancePresetId } from "../../appearance-presets";

export type ChatDisplayStyle = "document" | "bubble";
export type UserBubbleColorId = "theme" | UserBubblePresetId;
type UserBubblePresetId = "blue" | "neutral" | "green" | "indigo" | "coral" | "amber" | "graphite";
export type AssistantBubbleColorId = "theme" | AssistantBubblePresetId;
type AssistantBubblePresetId = "neutral" | "mist" | "warm" | "sage" | "lavender" | "rose";

export interface ChatDisplayPreferences {
  chatStyle: ChatDisplayStyle;
  userBubbleColor: UserBubbleColorId;
  assistantBubbleColor: AssistantBubbleColorId;
}

export interface ChatDisplaySnapshot extends ChatDisplayPreferences {
  error: "read" | "save" | null;
}

export interface BubbleToneTokens {
  readonly bg: string;
  readonly fg: string;
  readonly border: string;
  readonly selectionBg?: string;
}

export interface BubbleColorPreset<Id extends string> {
  readonly id: Id;
  readonly labelZh: string;
  readonly labelEn: string;
  readonly swatch: { readonly light: string; readonly dark: string };
  readonly light: BubbleToneTokens;
  readonly dark: BubbleToneTokens;
}

export const USER_BUBBLE_PRESETS: readonly BubbleColorPreset<UserBubblePresetId>[] = [
  {
    id: "blue",
    labelZh: "雾蓝",
    labelEn: "Slate Blue",
    swatch: { light: "#4A6FA5", dark: "#4B73A3" },
    light: { bg: "#4A6FA5", fg: "#FFFFFF", border: "transparent", selectionBg: "rgba(255, 255, 255, 0.28)" },
    dark: { bg: "#3F6490", fg: "#F5F5F7", border: "transparent", selectionBg: "rgba(255, 255, 255, 0.28)" },
  },
  {
    id: "neutral",
    labelZh: "中性灰",
    labelEn: "Neutral",
    swatch: { light: "#DCDCE0", dark: "#3A3B40" },
    light: { bg: "#DCDCE0", fg: "#242427", border: "transparent" },
    dark: { bg: "#3A3B40", fg: "#F2F2F3", border: "transparent" },
  },
  {
    id: "green",
    labelZh: "松绿",
    labelEn: "Pine",
    swatch: { light: "#4A7C64", dark: "#4A7C64" },
    light: { bg: "#4A7C64", fg: "#FFFFFF", border: "transparent", selectionBg: "rgba(255, 255, 255, 0.28)" },
    dark: { bg: "#3E6B55", fg: "#F5F5F7", border: "transparent", selectionBg: "rgba(255, 255, 255, 0.28)" },
  },
  {
    id: "indigo",
    labelZh: "暮紫",
    labelEn: "Indigo",
    swatch: { light: "#656296", dark: "#67649C" },
    light: { bg: "#656296", fg: "#FFFFFF", border: "transparent", selectionBg: "rgba(255, 255, 255, 0.28)" },
    dark: { bg: "#59568A", fg: "#F5F5F7", border: "transparent", selectionBg: "rgba(255, 255, 255, 0.28)" },
  },
  {
    id: "coral",
    labelZh: "陶红",
    labelEn: "Terracotta",
    swatch: { light: "#AE5D52", dark: "#AE5E53" },
    light: { bg: "#AE5D52", fg: "#FFFFFF", border: "transparent", selectionBg: "rgba(255, 255, 255, 0.28)" },
    dark: { bg: "#9B5147", fg: "#F5F5F7", border: "transparent", selectionBg: "rgba(255, 255, 255, 0.28)" },
  },
  {
    id: "amber",
    labelZh: "暖茶",
    labelEn: "Warm Amber",
    swatch: { light: "#946938", dark: "#966A3A" },
    light: { bg: "#946938", fg: "#FFFFFF", border: "transparent", selectionBg: "rgba(255, 255, 255, 0.28)" },
    dark: { bg: "#8A6235", fg: "#F5F5F7", border: "transparent", selectionBg: "rgba(255, 255, 255, 0.28)" },
  },
  {
    id: "graphite",
    labelZh: "石墨",
    labelEn: "Graphite",
    swatch: { light: "#2A2B2F", dark: "#646975" },
    light: { bg: "#2A2B2F", fg: "#FAFAFA", border: "transparent", selectionBg: "rgba(255, 255, 255, 0.28)" },
    dark: { bg: "#525660", fg: "#F5F5F7", border: "color-mix(in oklab, #ffffff 10%, transparent)", selectionBg: "rgba(255, 255, 255, 0.28)" },
  },
] as const;

export const ASSISTANT_BUBBLE_PRESETS: readonly BubbleColorPreset<AssistantBubblePresetId>[] = [
  {
    id: "neutral",
    labelZh: "中性",
    labelEn: "Neutral",
    swatch: { light: "#E4E4E8", dark: "#36373D" },
    light: { bg: "#EDEEF1", fg: "#23262C", border: "#E2E3E7" },
    dark: { bg: "#282A2E", fg: "#F2F2F3", border: "#35383E" },
  },
  {
    id: "mist",
    labelZh: "云雾蓝",
    labelEn: "Mist",
    swatch: { light: "#CEDCE9", dark: "#364659" },
    light: { bg: "#ECF2F7", fg: "var(--foreground)", border: "#DCE6F0" },
    dark: { bg: "#212933", fg: "var(--foreground)", border: "#2A3440" },
  },
  {
    id: "warm",
    labelZh: "暖米",
    labelEn: "Warm Sand",
    swatch: { light: "#E4D8C6", dark: "#4A4136" },
    light: { bg: "#F4EFE7", fg: "var(--foreground)", border: "#E7DFD3" },
    dark: { bg: "#292520", fg: "var(--foreground)", border: "#35302A" },
  },
  {
    id: "sage",
    labelZh: "鼠尾草",
    labelEn: "Sage",
    swatch: { light: "#CDE0D4", dark: "#35483E" },
    light: { bg: "#EBF2EE", fg: "var(--foreground)", border: "#DCE7E0" },
    dark: { bg: "#202924", fg: "var(--foreground)", border: "#2B3730" },
  },
  {
    id: "lavender",
    labelZh: "浅薰",
    labelEn: "Lavender",
    swatch: { light: "#D9D0EA", dark: "#433C56" },
    light: { bg: "#F1EEF7", fg: "var(--foreground)", border: "#E4DFF0" },
    dark: { bg: "#262330", fg: "var(--foreground)", border: "#332F40" },
  },
  {
    id: "rose",
    labelZh: "柔粉",
    labelEn: "Rose",
    swatch: { light: "#E7CFD6", dark: "#503B43" },
    light: { bg: "#F6EEF0", fg: "var(--foreground)", border: "#EADEE2" },
    dark: { bg: "#2C2327", fg: "var(--foreground)", border: "#3A2E33" },
  },
] as const;

export const CHAT_DISPLAY_STORAGE_KEY = "kulo:chat-display";
export const DEFAULT_CHAT_DISPLAY: ChatDisplayPreferences = {
  chatStyle: "bubble",
  userBubbleColor: "theme",
  assistantBubbleColor: "theme",
};

const USER_PRESET_MAP = new Map<string, BubbleColorPreset<UserBubblePresetId>>(
  USER_BUBBLE_PRESETS.map((p) => [p.id, p]),
);
const ASSISTANT_PRESET_MAP = new Map<string, BubbleColorPreset<AssistantBubblePresetId>>(
  ASSISTANT_BUBBLE_PRESETS.map((p) => [p.id, p]),
);

const isChatStyle = (v: unknown): v is ChatDisplayStyle => v === "document" || v === "bubble";
const isUserBubbleColor = (v: unknown): v is UserBubbleColorId => typeof v === "string" && (v === "theme" || USER_PRESET_MAP.has(v));
const isAssistantBubbleColor = (v: unknown): v is AssistantBubbleColorId => typeof v === "string" && (v === "theme" || ASSISTANT_PRESET_MAP.has(v));

export function getUserBubblePreset(id: UserBubblePresetId): BubbleColorPreset<UserBubblePresetId> {
  return USER_PRESET_MAP.get(id) ?? USER_BUBBLE_PRESETS[0]!;
}

export function getAssistantBubblePreset(id: AssistantBubblePresetId): BubbleColorPreset<AssistantBubblePresetId> {
  return ASSISTANT_PRESET_MAP.get(id) ?? ASSISTANT_BUBBLE_PRESETS[0]!;
}

export function parseChatDisplayPreferences(raw: unknown): ChatDisplayPreferences {
  let value: unknown = raw;
  if (typeof raw === "string") {
    try { value = JSON.parse(raw); } catch { return { ...DEFAULT_CHAT_DISPLAY }; }
  }
  const obj = value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
  return {
    chatStyle: isChatStyle(obj.chatStyle) ? obj.chatStyle : DEFAULT_CHAT_DISPLAY.chatStyle,
    userBubbleColor: isUserBubbleColor(obj.userBubbleColor) ? obj.userBubbleColor : DEFAULT_CHAT_DISPLAY.userBubbleColor,
    assistantBubbleColor: isAssistantBubbleColor(obj.assistantBubbleColor) ? obj.assistantBubbleColor : DEFAULT_CHAT_DISPLAY.assistantBubbleColor,
  };
}

export function applyChatDisplayToRoot(
  prefs: ChatDisplayPreferences,
  mode: "light" | "dark",
  root: HTMLElement,
  preset: AppearancePresetId = DEFAULT_PRESET,
  custom?: AppearanceCustomization | null,
): void {
  const theme = themeBubbles(preset, mode, custom);
  const userTone: BubbleToneTokens = prefs.userBubbleColor === "theme" ? theme.user : getUserBubblePreset(prefs.userBubbleColor)[mode];
  const assistantTone = prefs.assistantBubbleColor === "theme" ? theme.assistant : getAssistantBubblePreset(prefs.assistantBubbleColor)[mode];
  root.dataset.chatStyle = prefs.chatStyle;
  root.dataset.userBubbleColor = prefs.userBubbleColor;
  root.dataset.assistantBubbleColor = prefs.assistantBubbleColor;
  root.style.setProperty("--kulo-user-bubble-bg", userTone.bg);
  root.style.setProperty("--kulo-user-bubble-fg", userTone.fg);
  root.style.setProperty("--kulo-user-bubble-border", userTone.border);
  if (userTone.selectionBg) root.style.setProperty("--kulo-user-bubble-selection", userTone.selectionBg);
  else root.style.removeProperty("--kulo-user-bubble-selection");
  root.style.setProperty("--kulo-assistant-bubble-bg", assistantTone.bg);
  root.style.setProperty("--kulo-assistant-bubble-fg", assistantTone.fg);
  root.style.setProperty("--kulo-assistant-bubble-border", assistantTone.border);
}

const listeners = new Set<() => void>();
let cached: ChatDisplaySnapshot | undefined;

function emit(next: ChatDisplaySnapshot): void {
  cached = next;
  listeners.forEach((fn) => fn());
}

export function getChatDisplayPreferences(): ChatDisplaySnapshot {
  if (cached) return cached;
  try {
    const raw = typeof localStorage === "undefined" ? null : localStorage.getItem(CHAT_DISPLAY_STORAGE_KEY);
    return (cached = { ...parseChatDisplayPreferences(raw), error: null });
  } catch {
    return (cached = { ...DEFAULT_CHAT_DISPLAY, error: "read" });
  }
}

export function saveChatDisplayPreferences(patch: Partial<ChatDisplayPreferences>): boolean {
  const cur = getChatDisplayPreferences();
  const next: ChatDisplayPreferences = {
    chatStyle: patch.chatStyle ?? cur.chatStyle,
    userBubbleColor: patch.userBubbleColor ?? cur.userBubbleColor,
    assistantBubbleColor: patch.assistantBubbleColor ?? cur.assistantBubbleColor,
  };
  if (!isChatStyle(next.chatStyle) || !isUserBubbleColor(next.userBubbleColor) || !isAssistantBubbleColor(next.assistantBubbleColor)) {
    throw new TypeError("Invalid chat display preferences");
  }
  try {
    localStorage.setItem(CHAT_DISPLAY_STORAGE_KEY, JSON.stringify(next));
  } catch {
    emit({ ...cur, error: "save" });
    return false;
  }
  emit({ ...next, error: null });
  return true;
}

function onStorage(e: StorageEvent): void {
  if (e.key === CHAT_DISPLAY_STORAGE_KEY || e.key === null) {
    emit({ ...parseChatDisplayPreferences(e.key === null ? null : e.newValue), error: null });
  }
}

export function subscribeChatDisplayPreferences(fn: () => void): () => void {
  if (!listeners.size && typeof window !== "undefined") window.addEventListener("storage", onStorage);
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
    if (!listeners.size && typeof window !== "undefined") window.removeEventListener("storage", onStorage);
  };
}

export function useChatDisplayPreferences() {
  const snap = useSyncExternalStore(subscribeChatDisplayPreferences, getChatDisplayPreferences, getChatDisplayPreferences);
  const setChatStyle = useCallback((chatStyle: ChatDisplayStyle) => { saveChatDisplayPreferences({ chatStyle }); }, []);
  const setUserBubbleColor = useCallback((userBubbleColor: UserBubbleColorId) => { saveChatDisplayPreferences({ userBubbleColor }); }, []);
  const setAssistantBubbleColor = useCallback((assistantBubbleColor: AssistantBubbleColorId) => { saveChatDisplayPreferences({ assistantBubbleColor }); }, []);
  return { ...snap, setChatStyle, setUserBubbleColor, setAssistantBubbleColor };
}

export function useSyncChatDisplayToRoot(
  resolvedMode: "light" | "dark", preset: AppearancePresetId, custom: AppearanceCustomization | null,
): ChatDisplaySnapshot {
  const snap = useSyncExternalStore(subscribeChatDisplayPreferences, getChatDisplayPreferences, getChatDisplayPreferences);
  useLayoutEffect(() => {
    if (typeof document === "undefined") return;
    applyChatDisplayToRoot(snap, resolvedMode, document.documentElement, preset, custom);
  }, [snap.chatStyle, snap.userBubbleColor, snap.assistantBubbleColor, resolvedMode, preset, custom]);
  return snap;
}
