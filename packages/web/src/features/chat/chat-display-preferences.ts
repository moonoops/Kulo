/** Persisted chat display preferences (document vs adaptive bubble mode & left/right bubble tints). */
import { useCallback, useLayoutEffect, useSyncExternalStore } from "react";

export type ChatDisplayStyle = "document" | "bubble";
export type UserBubbleColorId = "blue" | "neutral" | "green" | "indigo" | "coral" | "amber" | "graphite";
export type AssistantBubbleColorId = "neutral" | "mist" | "warm" | "sage" | "lavender" | "rose";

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

export const USER_BUBBLE_PRESETS: readonly BubbleColorPreset<UserBubbleColorId>[] = [
  {
    id: "blue",
    labelZh: "iMessage 蓝",
    labelEn: "iMessage Blue",
    swatch: { light: "#007AFF", dark: "#0A84FF" },
    light: { bg: "#007AFF", fg: "#FFFFFF", border: "transparent", selectionBg: "rgba(255, 255, 255, 0.30)" },
    dark: { bg: "#0A84FF", fg: "#FFFFFF", border: "transparent", selectionBg: "rgba(255, 255, 255, 0.30)" },
  },
  {
    id: "neutral",
    labelZh: "中性灰",
    labelEn: "Neutral",
    swatch: { light: "#D8D8DD", dark: "#3A3A3D" },
    light: { bg: "var(--default)", fg: "var(--default-foreground)", border: "color-mix(in oklab, var(--foreground) 8%, transparent)" },
    dark: { bg: "var(--default)", fg: "var(--default-foreground)", border: "color-mix(in oklab, var(--foreground) 10%, transparent)" },
  },
  {
    id: "green",
    labelZh: "晴绿",
    labelEn: "Green",
    swatch: { light: "#28B84D", dark: "#24A148" },
    light: { bg: "#28B84D", fg: "#FFFFFF", border: "transparent", selectionBg: "rgba(255, 255, 255, 0.30)" },
    dark: { bg: "#24A148", fg: "#FFFFFF", border: "transparent", selectionBg: "rgba(255, 255, 255, 0.30)" },
  },
  {
    id: "indigo",
    labelZh: "暮紫",
    labelEn: "Indigo",
    swatch: { light: "#5856D6", dark: "#5E5CE6" },
    light: { bg: "#5856D6", fg: "#FFFFFF", border: "transparent", selectionBg: "rgba(255, 255, 255, 0.30)" },
    dark: { bg: "#5E5CE6", fg: "#FFFFFF", border: "transparent", selectionBg: "rgba(255, 255, 255, 0.30)" },
  },
  {
    id: "coral",
    labelZh: "珊瑚",
    labelEn: "Coral",
    swatch: { light: "#E05643", dark: "#DB5A49" },
    light: { bg: "#E05643", fg: "#FFFFFF", border: "transparent", selectionBg: "rgba(255, 255, 255, 0.30)" },
    dark: { bg: "#DB5A49", fg: "#FFFFFF", border: "transparent", selectionBg: "rgba(255, 255, 255, 0.30)" },
  },
  {
    id: "amber",
    labelZh: "暖茶",
    labelEn: "Warm Amber",
    swatch: { light: "#B97222", dark: "#C47B29" },
    light: { bg: "#B97222", fg: "#FFFFFF", border: "transparent", selectionBg: "rgba(255, 255, 255, 0.30)" },
    dark: { bg: "#C47B29", fg: "#FFFFFF", border: "transparent", selectionBg: "rgba(255, 255, 255, 0.30)" },
  },
  {
    id: "graphite",
    labelZh: "石墨",
    labelEn: "Graphite",
    swatch: { light: "#242426", dark: "#48484C" },
    light: { bg: "#242426", fg: "#FAFAFA", border: "transparent", selectionBg: "rgba(255, 255, 255, 0.28)" },
    dark: { bg: "#3A3A3D", fg: "#F5F5F7", border: "color-mix(in oklab, #ffffff 12%, transparent)", selectionBg: "rgba(255, 255, 255, 0.28)" },
  },
] as const;

export const ASSISTANT_BUBBLE_PRESETS: readonly BubbleColorPreset<AssistantBubbleColorId>[] = [
  {
    id: "neutral",
    labelZh: "中性",
    labelEn: "Neutral",
    swatch: { light: "#E5E5EA", dark: "#2F2F33" },
    light: {
      bg: "color-mix(in oklab, var(--surface-secondary) 85%, var(--foreground) 4%)",
      fg: "var(--foreground)",
      border: "color-mix(in oklab, var(--foreground) 8%, transparent)",
    },
    dark: {
      bg: "color-mix(in oklab, var(--surface-secondary) 82%, var(--foreground) 5%)",
      fg: "var(--foreground)",
      border: "color-mix(in oklab, var(--foreground) 9%, transparent)",
    },
  },
  {
    id: "mist",
    labelZh: "云雾蓝",
    labelEn: "Mist",
    swatch: { light: "#DCEBFA", dark: "#223247" },
    light: { bg: "#E8F1FC", fg: "var(--foreground)", border: "#D0E2F6" },
    dark: { bg: "#1E2938", fg: "var(--foreground)", border: "#2D3E56" },
  },
  {
    id: "warm",
    labelZh: "暖米",
    labelEn: "Warm Sand",
    swatch: { light: "#EDE3D4", dark: "#342E26" },
    light: { bg: "#F2ECE1", fg: "var(--foreground)", border: "#E3D7C5" },
    dark: { bg: "#2B2620", fg: "var(--foreground)", border: "#3F372E" },
  },
  {
    id: "sage",
    labelZh: "鼠尾草",
    labelEn: "Sage",
    swatch: { light: "#DCECE2", dark: "#223329" },
    light: { bg: "#E6F1EA", fg: "var(--foreground)", border: "#CCE1D3" },
    dark: { bg: "#1E2B24", fg: "var(--foreground)", border: "#2E4237" },
  },
  {
    id: "lavender",
    labelZh: "浅薰",
    labelEn: "Lavender",
    swatch: { light: "#E7E0F6", dark: "#302942" },
    light: { bg: "#EFEBF9", fg: "var(--foreground)", border: "#DCD3F2" },
    dark: { bg: "#282336", fg: "var(--foreground)", border: "#3D3553" },
  },
  {
    id: "rose",
    labelZh: "柔粉",
    labelEn: "Rose",
    swatch: { light: "#F2DFE6", dark: "#3B2830" },
    light: { bg: "#F6EAEE", fg: "var(--foreground)", border: "#E8D1D9" },
    dark: { bg: "#312329", fg: "var(--foreground)", border: "#48333D" },
  },
] as const;

export const CHAT_DISPLAY_STORAGE_KEY = "kulo:chat-display";
export const DEFAULT_CHAT_DISPLAY: ChatDisplayPreferences = {
  chatStyle: "document",
  userBubbleColor: "blue",
  assistantBubbleColor: "neutral",
};

const USER_PRESET_MAP = new Map<string, BubbleColorPreset<UserBubbleColorId>>(
  USER_BUBBLE_PRESETS.map((p) => [p.id, p]),
);
const ASSISTANT_PRESET_MAP = new Map<string, BubbleColorPreset<AssistantBubbleColorId>>(
  ASSISTANT_BUBBLE_PRESETS.map((p) => [p.id, p]),
);

const isChatStyle = (v: unknown): v is ChatDisplayStyle => v === "document" || v === "bubble";
const isUserBubbleColor = (v: unknown): v is UserBubbleColorId => typeof v === "string" && USER_PRESET_MAP.has(v);
const isAssistantBubbleColor = (v: unknown): v is AssistantBubbleColorId => typeof v === "string" && ASSISTANT_PRESET_MAP.has(v);

export function getUserBubblePreset(id: UserBubbleColorId): BubbleColorPreset<UserBubbleColorId> {
  return USER_PRESET_MAP.get(id) ?? USER_BUBBLE_PRESETS[0]!;
}

export function getAssistantBubblePreset(id: AssistantBubbleColorId): BubbleColorPreset<AssistantBubbleColorId> {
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
): void {
  const userTone = getUserBubblePreset(prefs.userBubbleColor)[mode];
  const assistantTone = getAssistantBubblePreset(prefs.assistantBubbleColor)[mode];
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

export function useSyncChatDisplayToRoot(resolvedMode: "light" | "dark"): ChatDisplaySnapshot {
  const snap = useSyncExternalStore(subscribeChatDisplayPreferences, getChatDisplayPreferences, getChatDisplayPreferences);
  useLayoutEffect(() => {
    if (typeof document === "undefined") return;
    applyChatDisplayToRoot(snap, resolvedMode, document.documentElement);
  }, [snap.chatStyle, snap.userBubbleColor, snap.assistantBubbleColor, resolvedMode]);
  return snap;
}
