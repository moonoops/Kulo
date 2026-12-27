import { describe, expect, it } from "vitest";
import { isComposingKeyboardEvent, isMacShortcutPlatform, resolveKeyboardShortcut,
  type ShortcutKeyLike } from "./shortcuts";

const base: ShortcutKeyLike = { key: "", metaKey: false, ctrlKey: false, altKey: false,
  shiftKey: false };
const mac = { platform: "MacIntel", desktopManaged: false };
const win = { platform: "Win32", desktopManaged: false };

describe("keyboard shortcut resolution", () => {
  it("resolves browser-safe shortcuts on macOS and non-macOS while never hijacking reserved keys",
    () => {
    expect([isMacShortcutPlatform("MacIntel"), isMacShortcutPlatform("Win32")]).toEqual([true, false]);
    const cases: Array<[Partial<ShortcutKeyLike>, typeof mac, string | undefined]> = [
      [{ key: "k", metaKey: true }, mac, "search-conversations"],
      [{ key: "f", metaKey: true }, mac, "find-in-conversation"],
      [{ key: "\\", code: "Backslash", metaKey: true }, mac, "toggle-left-panel"],
      [{ key: "|", code: "Backslash", metaKey: true, shiftKey: true }, mac, "toggle-right-panel"],
      [{ key: ".", code: "Period", metaKey: true }, mac, "stop-generation"],
      [{ key: "C", metaKey: true, shiftKey: true }, mac, "copy-last-reply"],
      [{ key: "s", metaKey: true }, mac, "save-active"],
      [{ key: "k", ctrlKey: true }, win, "search-conversations"],
      [{ key: "f", ctrlKey: true }, win, "find-in-conversation"],
      [{ key: "k", metaKey: true }, win, undefined],
      [{ key: "k", ctrlKey: true }, mac, undefined],
    ];
    for (const [ev, opt, expected] of cases) expect(resolveKeyboardShortcut({ ...base, ...ev },
      opt)).toBe(expected);
    for (const key of ["w", "n", ",", "1", "r",
      "t"]) expect(resolveKeyboardShortcut({ ...base, key, metaKey: true },
      mac)).toBeUndefined();
  });

  it("defers menu shortcuts in desktopManaged mode and ignores IME/prevented events", () => {
    const desktop = { platform: "MacIntel", desktopManaged: true };
    for (const ev of [{ key: "k", metaKey: true }, { key: "f", metaKey: true },
      { key: "s", metaKey: true }]) {
      expect(resolveKeyboardShortcut({ ...base, ...ev }, desktop)).toBeUndefined();
    }
    expect(resolveKeyboardShortcut({ ...base, key: "Escape" }, desktop)).toBe("escape-layer");
    expect(resolveKeyboardShortcut({ ...base, key: "Escape" }, win)).toBe("escape-layer");
    expect(isComposingKeyboardEvent({ isComposing: true })).toBe(true);
    expect(isComposingKeyboardEvent({ keyCode: 229 })).toBe(true);
    expect(isComposingKeyboardEvent({ nativeEvent: { isComposing: true } })).toBe(true);
    expect(resolveKeyboardShortcut({ ...base, key: "Escape", isComposing: true }, mac)).toBeUndefined();
    expect(resolveKeyboardShortcut({ ...base, key: "Escape", keyCode: 229 }, mac)).toBeUndefined();
    expect(resolveKeyboardShortcut({ ...base, key: "k", metaKey: true, defaultPrevented: true },
      mac)).toBeUndefined();
  });
});
