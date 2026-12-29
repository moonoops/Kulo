import { APPEARANCE_COLOR_TOKENS, type AppearanceCustomization, type AppearancePalette } from "@kulo/protocol";

// Each choice supplies the same semantic surfaces to the workbench and its portals.
type Mode = "light" | "dark";
type Surfaces = Pick<AppearancePalette, "background" | "surface" | "surfaceSecondary" | "surfaceTertiary" |
  "overlay" | "fieldBackground" | "foreground" | "muted">;
interface Preset {
  id: string;
  zh: string;
  en: string;
  light: Surfaces;
  dark: Surfaces;
}

const ink = {
  light: {
    background: "#F5F3EF", foreground: "#211E1B", surface: "#FFFEFA", surfaceSecondary: "#FAF9F5",
    surfaceTertiary: "#EBE8E1", overlay: "#FFFFFF", muted: "#656058", default: "#EEEAE4",
    defaultForeground: "#211E1B", fieldBackground: "#FFFFFF", fieldForeground: "#211E1B",
    fieldPlaceholder: "#6B635B", accent: "#AB4807", accentForeground: "#FFFFFF", focus: "#BF540A",
    border: "#DFDBD4", separator: "#E2DFD9", segment: "#F1EDE9", segmentForeground: "#211E1B", success: "#14703E",
    successForeground: "#FFFFFF", warning: "#856103", warningForeground: "#FFFFFF", danger: "#B62531",
    dangerForeground: "#FFFFFF",
  },
  dark: {
    background: "#000000", foreground: "#F5F4F1", surface: "#070707", surfaceSecondary: "#0E0E0E",
    surfaceTertiary: "#242424", overlay: "#171717", muted: "#AAA8A4", default: "#202020",
    defaultForeground: "#F5F4F1", fieldBackground: "#151515", fieldForeground: "#F5F4F1",
    fieldPlaceholder: "#A9A6A1", accent: "#FF903E", accentForeground: "#170C03", focus: "#FFB477",
    border: "#303030", separator: "#252525", segment: "#272624", segmentForeground: "#FAF8F6", success: "#6EDD9B",
    successForeground: "#061A0E", warning: "#F5CF62", warningForeground: "#231B08", danger: "#FF837D",
    dangerForeground: "#290706",
  },
} satisfies Record<Mode, AppearancePalette>;

export const APPEARANCE_PRESETS = [
  { id: "ink", zh: "墨橙", en: "Ink Orange", ...ink },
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
export const DEFAULT_PRESET = "ink" satisfies AppearancePresetId;
export const isAppearancePreset = (id: unknown): id is AppearancePresetId => APPEARANCE_PRESETS.some((p) => p.id === id);

const tones = (bg: string, fg: string, border = bg) => ({ bg, fg, border });
const bubbles = {
  ink: {
    light: { user: tones("#FFE2C6", "#422109"), assistant: tones("#F4F3EF", "#211E1B", "#E6E3DC"), },
    dark: { user: tones("#402511", "#FFE6D1"), assistant: tones("#171717", "#F5F4F1", "#292929"), },
  },
  graphite: {
    light: { user: tones("#323235", "#FAFAFA"), assistant: tones("#EEEDEF", "#202124", "#DEDDE1"), },
    dark: { user: tones("#363537", "#F6F5F3"), assistant: tones("#242426", "#F3F3F5", "#323234"), },
  },
  mist: {
    light: { user: tones("#D9E7F9", "#1A3048"), assistant: tones("#EBF1F8", "#1D304A", "#DBE3EE"), },
    dark: { user: tones("#2B4360", "#F0F6FF"), assistant: tones("#1D2737", "#EEF4FF", "#2E3B4C"), },
  },
  pine: {
    light: { user: tones("#D4E9DE", "#1B382F"), assistant: tones("#EBF3EF", "#1A332F", "#DCE6E0"), },
    dark: { user: tones("#1E453E", "#EAF9F4"), assistant: tones("#1C2C2B", "#EEF7F5", "#293D3A"), },
  },
  tea: {
    light: { user: tones("#EFDDC7", "#442810"), assistant: tones("#F2ECE3", "#382E27", "#E6DCD0"), },
    dark: { user: tones("#4A3325", "#F9EADA"), assistant: tones("#302924", "#FCF5EC", "#423831"), },
  },
};

export function themeBubbles(id: AppearancePresetId, mode: Mode, custom?: AppearanceCustomization | null) {
  if (!custom || custom.useDefaultColors) return bubbles[id][mode];
  const colors = custom.palettes[mode];
  return {
    user: tones(colors.default, colors.defaultForeground),
    assistant: tones(colors.surfaceSecondary, colors.foreground, colors.border),
  };
}

export const PRESET_CONTROL_VARS = ["--kulo-action", "--kulo-action-fg", "--kulo-selected", "--kulo-selected-line"];

export function presetVariables(id: AppearancePresetId, mode: Mode): Record<string, string> {
  const colors = APPEARANCE_PRESETS.find((p) => p.id === id)![mode];
  const tokens: AppearancePalette = id === "ink" ? ink[mode] : {
    ...ink[mode], ...colors,
    default: colors.surfaceTertiary, defaultForeground: colors.foreground,
    fieldForeground: colors.foreground, fieldPlaceholder: colors.muted,
    segment: colors.surfaceTertiary, segmentForeground: colors.foreground,
    border: "color-mix(in srgb, var(--foreground) 16%, var(--surface))",
    separator: "color-mix(in srgb, var(--foreground) 11%, var(--surface))",
  };
  const keys = Object.keys(APPEARANCE_COLOR_TOKENS) as (keyof AppearancePalette)[];
  return {
    ...Object.fromEntries(keys.map((key) => [APPEARANCE_COLOR_TOKENS[key], tokens[key]])),
    "--kulo-action": "#FF903E", "--kulo-action-fg": "#1F1004",
    "--kulo-selected": id === "ink" ? (mode === "dark" ? "#25190F" : "#FFEBD8")
      : "color-mix(in srgb, var(--kulo-action) 10%, var(--surface))",
    "--kulo-selected-line": id === "ink" ? (mode === "dark" ? "#5C361A" : "#F3CCAB")
      : "color-mix(in srgb, var(--kulo-action) 30%, var(--surface))",
  };
}
