import { afterEach, describe, expect, it, vi } from "vitest";
import { appearanceContrast, validateAppearanceCustomization } from "@kulo/protocol";
import { stubStorage } from "../test/helpers/fixtures";
import { APPEARANCE_PRESETS, DEFAULT_PRESET, presetVariables, themeBubbles } from "./appearance-presets";
import { applyAppearanceCustomizationToRoot, parseAppearance, resolveMode } from "./kulo-appearance";
import { applyChatDisplayToRoot, CHAT_DISPLAY_STORAGE_KEY, DEFAULT_CHAT_DISPLAY, parseChatDisplayPreferences } from "./features/chat/chat-display-preferences";

const key = "kulo:appearance";
const bubbles = { chatStyle: "bubble", userBubbleColor: "neutral", assistantBubbleColor: "neutral" } as const;
function rootFixture() {
  const vars = new Map<string, string>();
  const root = {
    dataset: {}, style: {
      setProperty: (name: string, value: string) => vars.set(name, value),
      removeProperty: (name: string) => vars.delete(name),
    },
  } as unknown as HTMLElement;
  return { root, vars };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("appearance presets and independent bubble colors", () => {
  it("accepts only known presets and preserves legacy mode and font settings", () => {
    expect(parseAppearance("dark")).toEqual({ mode: "dark", chatFontSize: 14 });
    expect(parseAppearance({ preset: "unknown", mode: "light", chatFontSize: 17 }))
      .toEqual({ mode: "light", chatFontSize: 17 });
    expect(parseAppearance(JSON.stringify({ preset: "tea", mode: "system", chatFontSize: 20 })))
      .toEqual({ preset: "tea", mode: "system", chatFontSize: 20 });
  });

  it.each(["light", "dark"] as const)("changes all surfaces but keeps neutral bubbles fixed in %s", (mode) => {
    const { root, vars } = rootFixture();
    applyChatDisplayToRoot(bubbles, mode, root);
    const backgrounds = ["--kulo-user-bubble-bg", "--kulo-assistant-bubble-bg"].map((name) => vars.get(name));
    expect(backgrounds.every((value) => /^#[0-9a-f]{6}$/i.test(value!))).toBe(true);
    const surfaces = new Set<string>();
    for (const { id } of APPEARANCE_PRESETS) {
      applyAppearanceCustomizationToRoot(null, mode, root, id);
      surfaces.add(vars.get("--surface")!);
      expect([vars.get("--kulo-user-bubble-bg"), vars.get("--kulo-assistant-bubble-bg")]).toEqual(backgrounds);
      for (const bg of ["--background", "--surface", "--surface-secondary", "--surface-tertiary", "--overlay", "--field-background"]) {
        for (const fg of ["--foreground", "--muted"]) {
          expect(appearanceContrast(vars.get(fg)!, vars.get(bg)!)).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
    expect(surfaces.size).toBe(5);
  });

  it.each(["light", "dark"] as const)("follows each palette independently with readable text in %s", (mode) => {
    const { root, vars } = rootFixture();
    const legacy = parseChatDisplayPreferences({ userBubbleColor: "blue", assistantBubbleColor: "neutral" });
    expect(DEFAULT_PRESET).toBe("ink");
    expect(APPEARANCE_PRESETS.map(({ id }) => id)).toEqual(["ink", "graphite", "mist", "pine", "tea"]);
    for (const { id } of APPEARANCE_PRESETS) {
      const { user, assistant } = themeBubbles(id, mode);
      const palette = presetVariables(id, mode);
      for (const tone of [user, assistant]) expect(appearanceContrast(tone.bg, tone.fg)).toBeGreaterThanOrEqual(4.5);
      for (const surface of ["--surface", "--overlay", "--field-background"]) {
        expect(appearanceContrast(palette["--focus"]!, palette[surface]!)).toBeGreaterThanOrEqual(3);
        expect(appearanceContrast(palette["--accent"]!, palette[surface]!)).toBeGreaterThanOrEqual(4.5);
      }
      expect(appearanceContrast(palette["--kulo-action"]!, palette["--kulo-action-fg"]!)).toBeGreaterThanOrEqual(4.5);
      applyChatDisplayToRoot(legacy, mode, root, id);
      const mine = vars.get("--kulo-user-bubble-bg");
      const theirs = vars.get("--kulo-assistant-bubble-bg");
      expect(mine).toBe(mode === "light" ? "#4A6FA5" : "#3F6490");
      applyChatDisplayToRoot({ ...legacy, assistantBubbleColor: "theme" }, mode, root, id);
      expect(vars.get("--kulo-user-bubble-bg")).toBe(mine);
      expect(vars.get("--kulo-assistant-bubble-bg")).toBe(assistant.bg);
      applyChatDisplayToRoot({ ...legacy, userBubbleColor: "theme" }, mode, root, id);
      expect(vars.get("--kulo-user-bubble-bg")).toBe(user.bg);
      expect(vars.get("--kulo-user-bubble-selection")).toBeUndefined();
      expect(vars.get("--kulo-assistant-bubble-bg")).toBe(theirs);
      applyChatDisplayToRoot(DEFAULT_CHAT_DISPLAY, mode, root, id);
      expect(vars.get("--kulo-assistant-bubble-bg")).toBe(assistant.bg);
    }
  });

  it("remembers the same family on a system mode change without writing to chat preferences", async () => {
    const chat = JSON.stringify({ ...bubbles, userBubbleColor: "indigo", assistantBubbleColor: "rose" });
    const store = stubStorage("localStorage", [[key, '{"mode":"dark","chatFontSize":17}'], [CHAT_DISPLAY_STORAGE_KEY, chat]]);
    const app = await import("./kulo-appearance");
    app.setAppearanceTheme("pine", "light");
    app.setAppearanceTheme("pine", "system");
    const saved = parseAppearance(store.data.get(key));
    expect(saved).toEqual({ mode: "system", chatFontSize: 17, preset: "pine" });
    for (const dark of [true, false]) {
      const vars = presetVariables(saved.preset!, resolveMode(saved.mode, dark));
      expect(vars["--surface"]).toBe(dark ? "#152222" : "#F8FBF9");
    }
    expect(store.data.get(CHAT_DISPLAY_STORAGE_KEY)).toBe(chat);
    expect(store.setItem.mock.calls.map(([k]) => k)).toEqual([key, key]);
    const display = await import("./features/chat/chat-display-preferences");
    display.saveChatDisplayPreferences({ assistantBubbleColor: "sage" });
    expect(display.getChatDisplayPreferences()).toMatchObject({ userBubbleColor: "indigo", assistantBubbleColor: "sage" });
    display.saveChatDisplayPreferences({ userBubbleColor: "green" });
    expect(display.getChatDisplayPreferences()).toMatchObject({ userBubbleColor: "green", assistantBubbleColor: "sage" });
    expect(parseAppearance(store.data.get(key))).toEqual(saved);
  });

  it("retains personal colors and fonts when switching to a built-in preset and back", async () => {
    const store = stubStorage();
    const app = await import("./kulo-appearance");
    const personal = validateAppearanceCustomization({ name: "Custom", useDefaultColors: false, fonts: { chat: "Georgia" } });
    app.setAppearanceCustomization(personal);
    const { root, vars } = rootFixture();
    app.setAppearanceTheme("tea", "dark");
    const saved = parseAppearance(store.data.get(key));
    app.applyAppearanceCustomizationToRoot(saved.customization!, "dark", root, saved.preset);
    expect(vars.get("--surface")).toBe("#26221F");
    expect(vars.get("--kulo-chat-font")).toContain("Georgia");
    app.setAppearanceTheme("personal", "light");
    expect(app.getAppearanceCustomization()).toEqual(personal);
    app.applyAppearanceCustomizationToRoot(app.getAppearanceCustomization(), "light", root, saved.preset);
    expect(vars.get("--surface")).toBe(personal.palettes.light.surface);
    expect(vars.has("--kulo-action")).toBe(false);
    applyChatDisplayToRoot(DEFAULT_CHAT_DISPLAY, "light", root, "tea", personal);
    expect(vars.get("--kulo-user-bubble-bg")).toBe(personal.palettes.light.default);
  });
});
