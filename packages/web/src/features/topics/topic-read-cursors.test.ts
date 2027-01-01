import { describe, expect, it } from "vitest";
import { makeTicket, makeTopic } from "../../../test/helpers/fixtures";
import { topicMessageTime, visibleTopicRead } from "./topic-read-cursors";
import { parseSeenTopicActivities, reconcileTopicActivity, topicNotifications, type SeenTopicActivities } from "./use-topic-activity";

const topic = makeTopic({ id: "A", updatedAt: 999, lastMessageAt: 20 });
const reply = { id: 3, role: "assistant" as const, text: "reply", createdAt: 30 };
const activity = { busy: false, queuedCount: 0, lastAssistantMessageId: 3, lastAssistantMessageAt: 30 };
const open = { topicId: "A", readAt: 30 };

describe("topic read cursors", () => {
  it("distinguishes my own send from the first reply, including a summary with no live activity", () => {
    const receive = (seen: SeenTopicActivities, at: number, readAt?: number) => reconcileTopicActivity({
      topics: [{ ...topic, lastMessageAt: 50, lastAssistantMessageAt: at }], seen,
      tickets: [], topicActivities: {}, topicReadAt: readAt ? { A: readAt } : {},
    });
    const sent = receive({}, 0, 10);
    expect(sent.states.A?.unread).toBe(false);
    expect(receive({}, 30).states.A?.unread).toBe(true);
    const first = receive(sent.seen, 30, 10);
    expect(first.states.A?.unread).toBe(true);
    expect(receive(first.seen, 30, 30).states.A?.unread).toBe(false);
    const old = { A: { assistant: 1, settled: 1, tasks: {}, unread: true, unreadAt: 50 } };
    expect(receive(old, 30, 30).states.A?.unread).toBe(false);
  });

  it("counts a first late reply without a previous cursor, then resets when the conversation changes", () => {
    const initial = reconcileTopicActivity({ topics: [topic], tickets: [], topicActivities: {}, topicReadAt: {}, seen: {} });
    const first = reconcileTopicActivity({ topics: [topic], tickets: [], topicReadAt: {}, seen: initial.seen, topicActivities: { A: activity } });
    expect(first.states.A?.unread).toBe(true);
    const rotated = reconcileTopicActivity({ topics: [{ ...topic, conversationId: 987, lastAssistantMessageAt: 0 }],
      tickets: [], topicReadAt: {}, seen: first.seen, topicActivities: {} });
    expect(rotated.states.A?.unread).toBe(false);
  });

  it("cannot acknowledge a reply from outgoing, queued or system rows alone", () => {
    const summary = { ...topic, lastMessageAt: 40, lastAssistantMessageAt: 30 };
    const own = { id: 5, role: "user" as const, text: "next", createdAt: 40 };
    expect(visibleTopicRead(summary, undefined, [own])).toBeUndefined();
    expect(visibleTopicRead(summary, undefined, [{ ...reply, delivery: "queued" }, own])).toBeUndefined();
    expect(visibleTopicRead(summary, undefined, [{ ...own, role: "system_note" }])).toBeUndefined();
    expect(visibleTopicRead(summary, activity, [reply, own])).toEqual(open);
  });
  it("keeps the saved record and unaffected rows stable while another conversation is active", () => {
    const input = { topics: [topic, makeTopic({ id: "B" })], tickets: [], topicActivities: { A: activity }, seen: {} };
    const initial = reconcileTopicActivity(input);
    const busy = reconcileTopicActivity({ ...input, seen: initial.seen, topicActivities: { A: { ...activity, busy: true } } });
    expect(busy.seen).toBe(initial.seen);
    expect(busy.states.A).not.toBe(initial.states.A);
    expect(busy.states.B).toBe(initial.states.B);
    const changed = reconcileTopicActivity({ ...input, seen: busy.seen, topicActivities: { A: { ...activity, lastAssistantMessageId: 4 } } });
    expect(changed.seen.A?.unread).toBe(true);
    expect(initial.seen.A?.unread).toBe(false);
    expect(changed.seen.B).toBe(initial.seen.B);
    const removed = reconcileTopicActivity({ ...input, topics: [topic], seen: changed.seen });
    expect(Object.keys(removed.seen)).toEqual(["A"]);
    expect(changed.seen.B).toBeDefined();
  });

  it("tracks new tasks without mutating saved cursors and drops them only when read", () => {
    const step = (seen: SeenTopicActivities, tickets: ReturnType<typeof makeTicket>[], readableTopicId?: string) =>
      reconcileTopicActivity({ topics: [topic], tickets, seen, readableTopicId, topicActivities: { A: activity } });
    const saved = step({}, []).seen;
    const queued = makeTicket({ id: "q", originTopicId: "A", status: "queued" });
    const pending = step(saved, [queued]);
    expect(saved.A?.tasks).toEqual({});
    expect(pending.seen.A?.tasks.q).toBeDefined();
    expect(pending.states.A).toMatchObject({ queued: true, unread: false });
    const failed = step(pending.seen, [{ ...queued, status: "failed" }]);
    expect(failed.states.A).toMatchObject({ queued: false, unread: true });
    expect(step(failed.seen, []).seen).toBe(failed.seen);
    const cleared = step(failed.seen, [], "A");
    expect(cleared.seen.A?.tasks).toEqual({});
    expect(cleared.states.A?.unread).toBe(false);
    expect(step(cleared.seen, [], "A").seen).toBe(cleared.seen);
  });

  it("settles repeated topic IDs without rewriting storage or retaining a missing topic", () => {
    const input = { topics: [topic, makeTopic({ id: "B" })], tickets: [], topicActivities: {}, seen: {} };
    const initial = reconcileTopicActivity(input);
    const replacement = { ...input, topics: [{ ...topic, origin: "proactive" as const }, topic] };
    const first = reconcileTopicActivity({ ...replacement, seen: initial.seen });
    expect(Object.keys(first.seen)).toEqual(["A"]);
    expect(first.states.A?.unread).toBe(false);
    expect(reconcileTopicActivity({ ...replacement, seen: first.seen }).seen).toBe(first.seen);
  });

  it("keeps zero cursors through a real update and only compares recorded task keys", () => {
    const seen = parseSeenTopicActivities(JSON.stringify({ A: { assistant: null, settled: null, tasks: {}, unread: false, readAt: 0 } }));
    const queued = makeTicket({ id: "toString", originTopicId: "A", status: "queued" });
    const input = { topics: [topic], seen, tickets: [queued], topicActivities: {} };
    const first = reconcileTopicActivity(input);
    expect(first.states.A).toMatchObject({ queued: true, unread: false });
    expect(first.seen.A?.readAt).toBe(0);
    expect(Object.hasOwn(first.seen.A!.tasks, queued.id)).toBe(true);
    const next = reconcileTopicActivity({ ...input, seen: first.seen, tickets: [{ ...queued, status: "failed" }] });
    expect(next.states.A?.unread).toBe(true);
    expect(next.seen.A?.readAt).toBe(0);
  });

  it("uses message times rather than topic edits, with a Hub timestamp fallback only for undated messages", () => {
    expect(topicMessageTime(topic, activity, 40)).toBe(40);
    expect(topicMessageTime(topic, activity, 10)).toBe(30);
    expect(topicMessageTime(topic, undefined, 10)).toBe(20);
    expect(visibleTopicRead(topic, activity, [reply])).toEqual(open);
    const undated = { ...reply, createdAt: undefined };
    expect(visibleTopicRead(topic, activity, [undated])).toEqual(open);
    expect(visibleTopicRead({ ...topic, lastMessageAt: undefined }, undefined, [undated])).toEqual({ ...open, readAt: 999 });
  });

  it("waits for the displayed conversation to catch up with topic and activity changes", () => {
    expect(visibleTopicRead(undefined, activity, [reply])).toBeUndefined();
    expect(visibleTopicRead(topic, activity, [])).toBeUndefined();
    expect(visibleTopicRead(topic, activity, [{ ...reply, id: 2 }])).toBeUndefined();
    expect(visibleTopicRead(topic, activity, [{ ...reply, delivery: "queued" }])).toBeUndefined();
    expect(visibleTopicRead({ ...topic, lastMessageAt: 31 }, activity, [reply])).toBeUndefined();
    expect(visibleTopicRead({ ...topic, draft: true }, activity, [reply])).toBeUndefined();
  });

  it("does not let process rows advance the read position or cover an undelivered reply", () => {
    const step = { ...reply, id: 5, createdAt: 50, text: "", thinking: "working" };
    expect(visibleTopicRead(topic, undefined, [step])).toBeUndefined();
    expect(visibleTopicRead(topic, activity, [reply, step])).toEqual(open);
    expect(visibleTopicRead(topic, { ...activity, lastAssistantMessageId: 4, lastAssistantMessageAt: 40 }, [reply, step])).toBeUndefined();
  });

  it("restores unread replies across cold starts without assuming an unknown last sender was the assistant", () => {
    const cold = (at: number, lastAssistantMessageAt?: number) => reconcileTopicActivity({
      topics: [{ ...topic, lastAssistantMessageAt }], tickets: [], seen: {}, topicReadAt: { A: at }, topicActivities: {},
    }).states.A?.unread;
    expect(cold(10, 20)).toBe(true);
    expect(cold(20, 20)).toBe(false);
    expect(cold(10)).toBe(false);
  });

  it("clears a proactive notification once, retaining task failures, approvals and later status changes", () => {
    const tickets = [
      makeTicket({ id: "fail", status: "failed", originTopicId: "A" }),
      makeTicket({ id: "wait", status: "waiting", originTopicId: "A", waiting: { reason: "user", since: 1 } }),
    ];
    const check = (seen: SeenTopicActivities, at: number, proactiveSeq = 1, withTickets = tickets) =>
      reconcileTopicActivity({ topics: [{ ...topic, origin: "proactive", proactiveSeq }], topicActivities: { A: activity },
        tickets: withTickets, seen, topicReadAt: { A: at } });
    const old = check({}, 25);
    expect(old.states.A?.unread).toBe(true);
    const read = check(old.seen, 30);
    expect(read.states.A?.unread).toBe(false);
    expect(topicNotifications(tickets, "A")).toEqual({ failureCount: 1, attentionCount: 1 });
    const reloaded = parseSeenTopicActivities(JSON.stringify(read.seen));
    expect(check(reloaded, 30, 2).states.A?.unread).toBe(true);
    expect(check(reloaded, 30, 1, [makeTicket({ id: "fail", status: "running", originTopicId: "A" })]).states.A?.unread).toBe(true);
  });

  it("does not carry a superseded failure into the chat badge during a retry", () => {
    const failed = makeTicket({ id: "old", status: "failed", originTopicId: "A" });
    const retry = makeTicket({ id: "retry", status: "running", originTopicId: "A", supersedes: ["old"] });
    expect(topicNotifications([failed, retry], "A")).toEqual({ failureCount: 0, attentionCount: 0 });
    expect(topicNotifications([failed, { ...retry, originTopicId: "B" }], "A")).toEqual({ failureCount: 1, attentionCount: 0 });
  });

  it("applies an acknowledgement received before the message but never to a later reply", () => {
    const advance = (seen: SeenTopicActivities, id: number) => reconcileTopicActivity({
      topics: [topic], tickets: [], seen, topicReadAt: { A: 30 },
      topicActivities: { A: { ...activity, lastAssistantMessageId: id, lastAssistantMessageAt: id * 10 } },
    });
    const earlier = advance({}, 2);
    const covered = advance(earlier.seen, 3);
    expect(covered.states.A?.unread).toBe(false);
    const newer = advance(covered.seen, 4);
    expect(newer.states.A?.unread).toBe(true);
    const stale = reconcileTopicActivity({ topics: [topic], tickets: [], seen: newer.seen,
      topicReadAt: { A: 35 }, topicActivities: { A: activity } });
    expect(stale.states.A?.unread).toBe(true);
  });

  it("handles a late activity after the snapshot, including a remote read before the busy state clears", () => {
    const initial = reconcileTopicActivity({ topics: [topic], tickets: [], seen: {}, topicReadAt: { A: 20 }, topicActivities: {} });
    const check = (seen: SeenTopicActivities, at: number, busy: boolean) => reconcileTopicActivity({
      topics: [topic], tickets: [], seen, topicReadAt: { A: at }, topicActivities: { A: { ...activity, busy } },
    });
    const late = check(initial.seen, 20, true);
    expect(late.states.A).toMatchObject({ unread: true, running: true });
    const read = check(late.seen, 30, true);
    expect(read.states.A).toMatchObject({ unread: false, running: true });
    expect(check(read.seen, 30, false).states.A?.unread).toBe(false);
  });

  it("counts exact unread assistant replies from content-free timestamps across live and partial reads", () => {
    const ats = [10, 20, 30, 40, 50];
    const threeUnread = reconcileTopicActivity({
      topics: [{ ...topic, lastAssistantMessageAt: 50, assistantMessageAts: ats }],
      tickets: [],
      seen: {},
      topicReadAt: { A: 20 },
      topicActivities: { A: { ...activity, lastAssistantMessageId: 5, lastAssistantMessageAt: 50, assistantMessageAts: ats } },
    });
    expect(threeUnread.states.A).toMatchObject({ unread: true, unreadCount: 3 });

    const partial = reconcileTopicActivity({
      topics: [{ ...topic, lastAssistantMessageAt: 50, assistantMessageAts: ats }],
      tickets: [],
      seen: threeUnread.seen,
      topicReadAt: { A: 40 },
      topicActivities: { A: { ...activity, lastAssistantMessageId: 5, lastAssistantMessageAt: 50, assistantMessageAts: ats } },
    });
    expect(partial.states.A).toMatchObject({ unread: true, unreadCount: 1 });

    const cleared = reconcileTopicActivity({
      topics: [{ ...topic, lastAssistantMessageAt: 50, assistantMessageAts: ats }],
      tickets: [],
      seen: partial.seen,
      topicReadAt: { A: 50 },
      topicActivities: { A: { ...activity, lastAssistantMessageId: 5, lastAssistantMessageAt: 50, assistantMessageAts: ats } },
    });
    expect(cleared.states.A).toMatchObject({ unread: false, unreadCount: 0 });
  });
});
