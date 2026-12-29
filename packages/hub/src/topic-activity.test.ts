import { describe, expect, it } from "vitest";
import type { ChatDisplayItem } from "@kulo/protocol";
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
  it("keeps the previous reply through thinking and successive tool calls, including a failed call", () => {
    const live = { busy: true, queuedCount: 1, activeTools: [{ callId: "1", name: "read" }] };
    const messages: ChatDisplayItem[] = [
      { id: 1, role: "assistant", createdAt: 10, text: "Hello" },
      { id: 2, role: "user", createdAt: 20, text: "Check" },
    ];
    const previous = topicActivity(messages, live);
    const call = { id: "1", name: "read", argsSummary: "" };
    const steps: ChatDisplayItem[] = [
      { id: 3, role: "assistant", createdAt: 30, text: "", thinking: "thinking" },
      { id: 4, role: "assistant", createdAt: 40, text: "", toolCalls: [call] },
      { id: 5, role: "assistant", createdAt: 50, text: " ", parts: [{ partId: "blank", type: "markdown", text: " " }],
        toolCalls: [{ ...call, id: "2", result: { text: "failed", isError: true } }] },
    ];
    for (const step of steps) {
      messages.push(step);
      expect(topicActivity(messages, live)).toEqual(previous);
    }
    expect(topicActivity(steps, { ...live, busy: false })).toEqual({ busy: false, queuedCount: 1 });
    expect(topicActivity([...messages, { id: 6, role: "assistant", createdAt: 60, text: "Done" }], live))
      .toEqual({ busy: true, queuedCount: 1, lastAssistantMessageId: 6, lastAssistantMessageAt: 60 });
  });
  it("still announces content-only replies and visible progress alongside tool calls", () => {
    const replies: ChatDisplayItem[] = [
      { id: 1, role: "assistant", text: "", parts: [{ partId: "p", type: "image", assetId: "asset" }] },
      { id: 2, role: "assistant", text: "", parts: [{ partId: "p", type: "ui", cardId: "card", fallbackText: "Review" }] },
      { id: 3, role: "assistant", text: "", parts: [{ partId: "p", type: "code", code: "1+1" }] },
      { id: 4, role: "assistant", text: "Checking", speech: { groupId: "g", index: 0, kind: "progress" },
        toolCalls: [{ id: "t", name: "read", argsSummary: "" }] },
    ];
    for (const reply of replies) {
      expect(topicActivity([reply], { busy: true, queuedCount: 0, activeTools: [] }).lastAssistantMessageId).toBe(reply.id);
    }
  });
});
