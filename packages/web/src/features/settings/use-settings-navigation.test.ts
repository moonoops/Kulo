import { isValidElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reactHarness } from "../../../test/helpers/react-harness";
import { DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES, useDesktopPreferences, type DesktopPreferences, type DesktopPreferencesBridge } from "./desktop-preferences";
import { createSettingsSaveActivity, settingsSaveActivity } from "./settings-save-activity";
import { useSettingsNavigation } from "./use-settings-navigation";

void isValidElement;

vi.mock("react", async (orig) => (await import("../../../test/helpers/react-harness")).mockReactModule(await orig<typeof import("react")>()));

const first = Symbol("first");
const second = Symbol("second");
const renderNav = (dirty = false, active = true) => reactHarness.render(() => useSettingsNavigation(dirty, active));
const clearPending = () => {
  reactHarness.reset();
  settingsSaveActivity.setPending(first, false);
  settingsSaveActivity.setPending(second, false);
};

beforeEach(() => {
  clearPending();
  vi.useFakeTimers();
});
afterEach(() => {
  clearPending();
  vi.useRealTimers();
});

describe("settings save activity and navigation guard", () => {
  it("tracks multiple independent writers accurately", () => {
    const activity = createSettingsSaveActivity();
    const changed = vi.fn();
    const off = activity.subscribe(changed);
    const [a, b] = [Symbol(), Symbol()];
    activity.setPending(a, true);
    activity.setPending(a, true);
    activity.setPending(b, true);
    activity.setPending(a, false);
    expect([activity.getSnapshot(), changed.mock.calls.length]).toEqual([true, 1]);
    activity.setPending(b, false);
    expect([activity.getSnapshot(), activity.getServerSnapshot(), changed.mock.calls.length]).toEqual([false, false, 2]);
    off();
  });

  it("waits for pending saves, confirms failed dirty edits, and cancels superseded intents", () => {
    settingsSaveActivity.setPending(first, true);
    settingsSaveActivity.setPending(second, true);
    const action = vi.fn();
    renderNav(true).navigate(action);
    renderNav(true);
    vi.runAllTimers();
    expect(action).not.toHaveBeenCalled();

    settingsSaveActivity.setPending(first, false);
    renderNav(false);
    vi.runAllTimers();
    expect(action).not.toHaveBeenCalled();

    settingsSaveActivity.setPending(second, false);
    renderNav(false);
    vi.runAllTimers();
    expect(action).toHaveBeenCalledOnce();

    const [act2, cancel1, cancel2] = [vi.fn(), vi.fn(), vi.fn()];
    renderNav(true).navigate(vi.fn(), cancel1);
    renderNav(true).navigate(act2, cancel2);
    expect(cancel1).toHaveBeenCalledOnce();
    renderNav(true);
    vi.runAllTimers();
    const guard = renderNav(true);
    expect(guard.needsConfirmation).toBe(true);
    guard.cancel();
    expect(cancel2).toHaveBeenCalledOnce();
    expect(act2).not.toHaveBeenCalled();
    renderNav(true).navigate(act2);
    renderNav(true);
    vi.runAllTimers();
    renderNav(true).discard();
    expect(act2).toHaveBeenCalledOnce();
  });

  it("loads desktop preferences, saves background/notification patches, retries failures, and syncs external changes", async () => {
    vi.useRealTimers();
    let listener: ((prefs: DesktopPreferences) => void) | undefined;
    let stored: DesktopPreferences = { backgroundRunning: true, notifications: { ...DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES } };
    const bridge: DesktopPreferencesBridge = {
      get: vi.fn(async () => ({ ...stored, notifications: { ...stored.notifications } })), set: vi.fn(async (patch) => {
        stored = { backgroundRunning: patch.backgroundRunning ?? stored.backgroundRunning, notifications: { ...stored.notifications, ...(patch.notifications ?? {}) }, ...(patch.locale ? { locale: patch.locale } : {}) };
        return { ...stored, notifications: { ...stored.notifications } };
      }), onChange: vi.fn((cb) => {
        listener = cb;
        return () => {
          listener = undefined;
        };
      }),
    };
    const renderPrefs = () => reactHarness.render(() => useDesktopPreferences(bridge));
    expect(renderPrefs()).toMatchObject({ supported: true, loading: true, preferences: null });
    await Promise.resolve();
    await Promise.resolve();
    const loaded = renderPrefs();
    expect(loaded).toMatchObject({ loading: false, error: null, preferences: { backgroundRunning: true, notifications: { enabled: true, sound: false, badge: true } } });

    await loaded.setBackgroundRunning(false);
    expect(bridge.set).toHaveBeenCalledWith({ backgroundRunning: false });
    await renderPrefs().setNotifications({ sound: true });
    expect(renderPrefs().preferences?.notifications).toEqual({ enabled: true, sound: true, badge: true });

    (bridge.set as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("磁盘写入失败"));
    await renderPrefs().setNotifications({ badge: false });
    expect(renderPrefs().error).toBe("磁盘写入失败");
    await renderPrefs().retry();
    expect(renderPrefs()).toMatchObject({ error: null, preferences: { notifications: { enabled: true, sound: true, badge: false } } });

    listener?.({ backgroundRunning: true, notifications: { enabled: false, sound: false, badge: true }, locale: "en" });
    expect(renderPrefs().preferences).toEqual({ backgroundRunning: true, notifications: { enabled: false, sound: false, badge: true }, locale: "en" });
  });
});
