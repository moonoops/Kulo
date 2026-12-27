import { describe, expect, it } from "vitest";
import { topicActivity } from "./topic-activity.js";
import { createTopicNotificationBaseline, detectMainSessionNotification } from "./session-notifications.js";

describe("content-free topic activity", () => {
  it("carries the reply time separately from a later notification timestamp", () => {
    const live = { busy: false, queuedCount: 0, activeTools: [] };
    const { event } = detectMainSessionNotification({
      topicId: "group", previous: createTopicNotificationBaseline([], live), live, now: 81,
      messages: [
        { id: 3, role: "assistant", text: "Ready", createdAt: 60 },
        { id: 2, role: "assistant", text: "Checking", createdAt: 50 },
      ],
    });
    expect(event).toMatchObject({ kind: "reply_completed", messageAt: 60, createdAt: 81, summary: "Ready" });
  });
  it("tracks assistant replies and queue state without leaking message or tool content", () => {
    const activity = topicActivity([
      { id: 4, role: "assistant", createdAt: 42, text: "private reply" },
      { id: 5, role: "user", text: "private question" },
      { id: 3, role: "assistant", createdAt: 41, text: "another private reply" },
    ], { busy: true, queuedCount: 2, streamingText: "private stream", activeTools: [{ callId: "tool", name: "private-tool" }] });
    expect(activity).toEqual({ busy: true, queuedCount: 2, lastAssistantMessageId: 4, lastAssistantMessageAt: 42 });
    expect(JSON.stringify(activity)).not.toContain("private");
  });
  it("does not count user messages as new replies", () => {
    expect(topicActivity([{ id: 1, role: "user", text: "hello" }], { busy: false, queuedCount: 0, activeTools: [] })).toEqual({ busy: false, queuedCount: 0 });
  });
});
