import { describe, expect, it, vi } from "vitest";
import { createDesktopIntentQueue, type DesktopBootIntent } from "../packages/desktop/src/desktop-intent-queue.js";
import { shouldRevealWindowForCommand, type DesktopAppCommand } from "../packages/desktop/src/desktop-menu.js";

describe("desktop boot-time intent queue", () => {
  it("buffers a boot-time notification or command intent and flushes it once ready", () => {
    const queue = createDesktopIntentQueue();
    const delivered: DesktopBootIntent[] = [];

    expect(queue.hasPending()).toBe(false);
    expect(queue.peek()).toBeUndefined();
    expect(queue.flush((intent) => delivered.push(intent))).toBe(false);
    expect(delivered).toEqual([]);

    expect(queue.enqueue({ type: "notification-open", topicId: "topic_alpha" })).toBe(true);
    expect(queue.hasPending()).toBe(true);
    expect(queue.peek()).toEqual({ type: "notification-open", topicId: "topic_alpha" });

    expect(queue.flush((intent) => delivered.push(intent))).toBe(true);
    expect(delivered).toEqual([{ type: "notification-open", topicId: "topic_alpha" }]);
    expect(queue.hasPending()).toBe(false);
    expect(queue.peek()).toBeUndefined();

    // Flushing again after consumption is a no-op
    expect(queue.flush((intent) => delivered.push(intent))).toBe(false);
    expect(delivered).toHaveLength(1);

    // Works identically for tray/menu commands
    expect(queue.enqueue({ type: "command", command: "new-topic" })).toBe(true);
    expect(queue.flush((intent) => delivered.push(intent))).toBe(true);
    expect(delivered.at(-1)).toEqual({ type: "command", command: "new-topic" });
    expect(queue.hasPending()).toBe(false);
  });

  it("keeps strictly one bounded slot where newer intents cleanly supersede older ones", () => {
    const queue = createDesktopIntentQueue();
    const delivered: DesktopBootIntent[] = [];

    expect(queue.enqueue({ type: "command", command: "new-topic" })).toBe(true);
    expect(queue.enqueue({ type: "command", command: "open-settings" })).toBe(true);
    expect(queue.peek()).toEqual({ type: "command", command: "open-settings" });

    expect(queue.enqueue({ type: "notification-open", topicId: "topic_1" })).toBe(true);
    expect(queue.enqueue({ type: "notification-open", topicId: "topic_2" })).toBe(true);
    expect(queue.peek()).toEqual({ type: "notification-open", topicId: "topic_2" });

    for (let i = 0; i < 25; i++) {
      expect(queue.enqueue({ type: "notification-open", topicId: `topic_${i}` })).toBe(true);
    }
    expect(queue.enqueue({ type: "command", command: "open-settings" })).toBe(true);

    expect(queue.flush((intent) => delivered.push(intent))).toBe(true);
    expect(delivered).toEqual([{ type: "command", command: "open-settings" }]);
    expect(queue.hasPending()).toBe(false);
  });

  it("clears the buffered intent even when delivery throws or boot fails", () => {
    const queue = createDesktopIntentQueue();
    const failingDeliver = vi.fn(() => {
      throw new Error("renderer crashed");
    });

    expect(queue.enqueue({ type: "notification-open", topicId: "topic_fail" })).toBe(true);
    expect(() => queue.flush(failingDeliver)).toThrow("renderer crashed");
    expect(failingDeliver).toHaveBeenCalledOnce();
    expect(queue.hasPending()).toBe(false);
    expect(queue.peek()).toBeUndefined();

    // Subsequent flush must not replay the failed intent
    const followUp = vi.fn();
    expect(queue.flush(followUp)).toBe(false);
    expect(followUp).not.toHaveBeenCalled();

    // Explicit clear discards buffered intent on boot failure / shutdown
    expect(queue.enqueue({ type: "command", command: "new-topic" })).toBe(true);
    queue.clear();
    expect(queue.hasPending()).toBe(false);
    expect(queue.flush(followUp)).toBe(false);
    expect(followUp).not.toHaveBeenCalled();
  });

  it("rejects malformed intents without clobbering a valid pending intent and isolates snapshots", () => {
    const queue = createDesktopIntentQueue();
    const input = { type: "notification-open" as const, topicId: "  topic_safe  " };

    expect(queue.enqueue(input)).toBe(true);
    input.topicId = "mutated";
    expect(queue.peek()).toEqual({ type: "notification-open", topicId: "topic_safe" });

    const peeked = queue.peek();
    if (peeked?.type === "notification-open") peeked.topicId = "tampered";
    expect(queue.peek()).toEqual({ type: "notification-open", topicId: "topic_safe" });

    // Malformed payloads are ignored and leave the valid buffered intent intact
    expect(queue.enqueue({ type: "notification-open", topicId: "" })).toBe(false);
    expect(queue.enqueue({ type: "notification-open", topicId: "   " })).toBe(false);
    expect(queue.enqueue({ type: "notification-open", topicId: "../escape" })).toBe(false);
    expect(queue.enqueue({ type: "command", command: "focus-composer" as DesktopAppCommand })).toBe(false);
    expect(queue.peek()).toEqual({ type: "notification-open", topicId: "topic_safe" });
  });

  it("simulates cold-boot dispatch where only reveal commands and notifications supersede and flush once ready", () => {
    const queue = createDesktopIntentQueue();
    let booting = true;
    let windowReady = false;
    const sent: Array<{ channel: string; payload: unknown }> = [];

    const dispatchCommand = (command: DesktopAppCommand) => {
      if (booting || !windowReady) {
        if (shouldRevealWindowForCommand(command)) queue.enqueue({ type: "command", command });
        return;
      }
      sent.push({ channel: "kulo:app-command", payload: command });
    };

    const dispatchNotification = (topicId: string) => {
      if (booting || !windowReady) {
        queue.enqueue({ type: "notification-open", topicId });
        return;
      }
      sent.push({ channel: "kulo:notification-open", payload: { topicId } });
    };

    dispatchCommand("new-topic");
    dispatchCommand("save-active"); // non-reveal command during cold boot must not overwrite
    dispatchNotification("topic_urgent");
    expect(sent).toEqual([]);

    windowReady = true;
    booting = false;
    queue.flush((intent) => {
      if (intent.type === "notification-open") dispatchNotification(intent.topicId);
      else dispatchCommand(intent.command);
    });

    expect(sent).toEqual([{ channel: "kulo:notification-open", payload: { topicId: "topic_urgent" } }]);
    expect(queue.hasPending()).toBe(false);
  });
});
