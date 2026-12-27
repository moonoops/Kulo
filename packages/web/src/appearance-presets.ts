import { APPEARANCE_COLOR_TOKENS, type AppearancePalette } from "@kulo/protocol";

// Each choice supplies the same semantic surfaces to the workbench and its portals.
// Chat bubbles and status colors are deliberately outside this palette.
type Surfaces = Pick<AppearancePalette, "background" | "surface" | "surfaceSecondary" | "surfaceTertiary" |
  "overlay" | "fieldBackground" | "foreground" | "muted">;
interface Preset {
  id: string;
  zh: string;
  en: string;
  light: Surfaces;
  dark: Surfaces;
}

export const APPEARANCE_PRESETS = [
  {
    id: "mist", zh: "雾蓝", en: "Mist Blue",
    light: {
      background: "#E1E7F0", surface: "#F8FAFD", surfaceSecondary: "#F0F4FA", surfaceTertiary: "#D9E4F4",
      overlay: "#FFFFFF", fieldBackground: "#FFFFFF", foreground: "#1F2B3F", muted: "#54647A",
    },
    dark: {
      background: "#131927", surface: "#171E2A", surfaceSecondary: "#1D2535", surfaceTertiary: "#313F56",
      overlay: "#222C3C", fieldBackground: "#2B3648", foreground: "#F2F5FA", muted: "#ABB8CE",
    },
  },
  {
    id: "graphite", zh: "石墨", en: "Graphite",
    light: {
      background: "#E7E8EB", surface: "#FBFBFC", surfaceSecondary: "#F4F5F6", surfaceTertiary: "#DEE0E5",
      overlay: "#FFFFFF", fieldBackground: "#FFFFFF", foreground: "#23262C", muted: "#5C6069",
    },
    dark: {
      background: "#131416", surface: "#191A1D", surfaceSecondary: "#1D1E21", surfaceTertiary: "#35383E",
      overlay: "#222428", fieldBackground: "#2D3035", foreground: "#F2F2F3", muted: "#B0B2B8",
    },
  },
  {
    id: "pine", zh: "松绿", en: "Pine",
    light: {
      background: "#E0EBE8", surface: "#F8FBF9", surfaceSecondary: "#EFF6F3", surfaceTertiary: "#D4E8E3",
      overlay: "#FFFFFF", fieldBackground: "#FFFFFF", foreground: "#1A332F", muted: "#4E6964",
    },
    dark: {
      background: "#101A1B", surface: "#152222", surfaceSecondary: "#1A2A2B", surfaceTertiary: "#2D4644",
      overlay: "#203130", fieldBackground: "#2B403E", foreground: "#EFF7F5", muted: "#A3BEB9",
    },
  },
  {
    id: "tea", zh: "暖茶", en: "Warm Tea",
    light: {
      background: "#EEE8E0", surface: "#FCFAF6", surfaceSecondary: "#F8F4EE", surfaceTertiary: "#EADFD1",
      overlay: "#FFFEFC", fieldBackground: "#FFFEFB", foreground: "#382E27", muted: "#6C5E53",
    },
    dark: {
      background: "#201B19", surface: "#26221F", surfaceSecondary: "#2C2623", surfaceTertiary: "#483E36",
      overlay: "#312C28", fieldBackground: "#3F3832", foreground: "#FBF4ED", muted: "#C5B4A8",
    },
  },
] as const satisfies readonly Preset[];

export type AppearancePresetId = (typeof APPEARANCE_PRESETS)[number]["id"];
export const DEFAULT_PRESET = "graphite" satisfies AppearancePresetId;
export const isAppearancePreset = (id: unknown): id is AppearancePresetId => APPEARANCE_PRESETS.some((p) => p.id === id);

export function presetVariables(id: AppearancePresetId, mode: "light" | "dark"): Record<string, string> {
  const colors = APPEARANCE_PRESETS.find((p) => p.id === id)![mode];
  const tokens = {
    ...colors,
    default: colors.surfaceTertiary, defaultForeground: colors.foreground,
    fieldForeground: colors.foreground, fieldPlaceholder: colors.muted,
    segment: colors.surfaceTertiary, segmentForeground: colors.foreground,
    border: "color-mix(in srgb, var(--foreground) 14%, var(--surface))",
    separator: "color-mix(in srgb, var(--foreground) 9%, transparent)",
  } satisfies Partial<AppearancePalette>;
  return Object.fromEntries((Object.keys(tokens) as (keyof typeof tokens)[]).map((key) => [APPEARANCE_COLOR_TOKENS[key], tokens[key]]));
}
