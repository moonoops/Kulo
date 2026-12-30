import { expect, it, vi } from "vitest";
import { createDesktopNotifications } from "../packages/desktop/src/notifications.js";

it("cancels a reply during native authorization without cancelling the newer request", async () => {
  const grants: Array<() => void> = [], shown: Array<string | undefined> = [];
  const notifications = createDesktopNotifications({
    authorize: deliver => new Promise<boolean>(resolve => grants.push(() => resolve(deliver()))),
    isSupported: () => true, isWindowFocused: () => false, onFocusWindow: vi.fn(),
    showNotification: payload => { shown.push(payload.eventId); },
  });
  const first = notifications.notify({ title: "Kulo", eventId: "first" });
  const next = notifications.notify({ title: "Kulo", eventId: "next" });
  notifications.cancel("first");
  for (const grant of grants) grant();
  expect(await first).toBe(false);
  expect(await next).toBe(true);
  expect(shown).toEqual(["next"]);
  notifications.dispose();
});

it("withdraws the exact delivered native notification and releases closed handles independently", () => {
  const closed = new Map<string, ReturnType<typeof vi.fn>>(), release = new Map<string, () => void>();
  const notifications = createDesktopNotifications({
    authorize: deliver => deliver(), isSupported: () => true, isWindowFocused: () => false, onFocusWindow: vi.fn(),
    showNotification: ({ eventId }, _open, track) => {
      const close = vi.fn();
      closed.set(eventId!, close);
      release.set(eventId!, track({ close }));
    },
  });
  for (const eventId of ["older", "newer", "approval"]) notifications.notify({ title: "Kulo", eventId });
  notifications.reset(); // reconnect clears pending requests, previously delivered items remain addressable
  notifications.cancel("older");
  notifications.cancel("older");
  expect(closed.get("older")).toHaveBeenCalledOnce();
  expect(closed.get("newer")).not.toHaveBeenCalled();
  expect(closed.get("approval")).not.toHaveBeenCalled();
  release.get("newer")!();
  notifications.cancel("newer");
  expect(closed.get("newer")).not.toHaveBeenCalled();
  notifications.dispose();
});
