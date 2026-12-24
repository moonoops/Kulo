import { describe, expect, it } from "vitest";
import { makeTicket, makeTopic } from "../../../test/helpers/fixtures";
import { topicMessageTime, visibleTopicRead } from "./topic-read-cursors";
import { parseSeenTopicActivities, reconcileTopicActivity, topicNotifications, type SeenTopicActivities } from "./use-topic-activity";

const topic = makeTopic({ id: "A", updatedAt: 999, lastMessageAt: 20 });
const reply = { id: 3, role: "assistant" as const, text: "reply", createdAt: 30 };
const activity = { busy: false, queuedCount: 0, lastAssistantMessageId: 3, lastAssistantMessageAt: 30 };
const open = { topicId: "A", readAt: 30 };

describe("topic read cursors", () => {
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

  it("preserves unread messages across cold starts without counting a topic rename as a message", () => {
    const cold = (at: number) => reconcileTopicActivity({
      topics: [topic], tickets: [], seen: {}, topicReadAt: { A: at }, topicActivities: {},
    }).states.A?.unread;
    expect(cold(10)).toBe(true);
    expect(cold(20)).toBe(false);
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
});
