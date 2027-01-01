import { describe, expect, it } from "vitest";
import type { ChatDisplayItem, TopicSummary } from "@kulo/protocol";
import { topicActivity } from "./topic-activity.js";
import { createTopicNotificationBaseline, detectMainSessionNotification } from "./session-notifications.js";
import { applyTopicPreview, summarizeTopicPreview } from "./state.js";

describe("content-free topic activity", () => {
  it("stores the last visible reply independently from outgoing messages and process rows", () => {
    const topic: TopicSummary = { id: "group", title: "Group", conversationId: 1, createdAt: 1, updatedAt: 1 };
    const send = { role: "user" as const, text: "question", createdAt: 10 };
    applyTopicPreview(topic, summarizeTopicPreview([send]), 10);
    expect(topic.lastAssistantMessageAt).toBe(0);
    const attachment: ChatDisplayItem = { id: 2, role: "assistant", text: "", createdAt: 20,
      parts: [{ partId: "part", type: "image", assetId: "asset" }] };
    const step = { id: 3, role: "assistant" as const, text: "", thinking: "working", createdAt: 30 };
    applyTopicPreview(topic, summarizeTopicPreview([send, attachment, step]), 30);
    expect(topic.lastAssistantMessageAt).toBe(20);
    applyTopicPreview(topic, summarizeTopicPreview([{ ...send, createdAt: 40 }]), 40);
    expect(topic).toMatchObject({ lastMessageAt: 40, lastAssistantMessageAt: 20 });
  });
  it("does not mistake a tool step for a completed reply while another member answers", () => {
    const author = { id: "one", name: "One" };
    const turn = { busy: true, queuedCount: 0, activeTools: [], author, workspaceTurnId: "w", sourceMessageId: 1 };
    const live = { ...turn, workspaceTurns: [turn] };
    const step: ChatDisplayItem = { id: 2, role: "assistant", text: "Working", author, workspaceSourceMessageId: 1,
      toolCalls: [{ id: "call", name: "read", argsSummary: "" }] };
    const check = (messages: ChatDisplayItem[], previous = createTopicNotificationBaseline([], live)) =>
      detectMainSessionNotification({ topicId: "group", previous, messages, live });
    const interim = check([step]);
    expect(interim.event).toBeNull();
    const other: ChatDisplayItem = { id: 3, role: "assistant", text: "Done", author: { id: "two", name: "Two" } };
    expect(check([step, other], interim.next).event).toMatchObject({ kind: "reply_completed", summary: "Done" });
  });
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
    expect(activity).toEqual({
      busy: true, queuedCount: 2, lastAssistantMessageId: 4, lastAssistantMessageAt: 42, assistantMessageAts: [41, 42],
    });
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
      .toEqual({ busy: true, queuedCount: 1, lastAssistantMessageId: 6, lastAssistantMessageAt: 60, assistantMessageAts: [10, 60] });
  });
  it("caps recent assistant reply timestamps at 100 in ascending order", () => {
    const many: ChatDisplayItem[] = Array.from({ length: 120 }, (_, i) => ({
      id: i + 1, role: "assistant" as const, createdAt: 1000 + (120 - i), text: `m${i}`,
    }));
    const activity = topicActivity(many, { busy: false, queuedCount: 0, activeTools: [] });
    expect(activity.assistantMessageAts).toHaveLength(100);
    expect(activity.assistantMessageAts?.[0]).toBe(1021);
    expect(activity.assistantMessageAts?.at(-1)).toBe(1120);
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
