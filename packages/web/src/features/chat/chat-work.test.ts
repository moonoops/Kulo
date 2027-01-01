import type { ChatWork, TicketCardView } from "@kulo/protocol";
import { describe, expect, it, vi } from "vitest";
import { makeTicket, makeTopic } from "../../../test/helpers/fixtures";
import { chatWorkState, stopChatWork } from "./chat-work";

const agents = [{ id: "kulo", name: "Kulo" }, { id: "a", name: "Neon" }, { id: "b", name: "Neon" }];
const members = agents.map(a => a.id);
const group = { kind: "topic", members, revision: 1 } as const;
const topics = [
  makeTopic({ id: "root", conversationId: 1, master: true }),
  makeTopic({ id: "dm", conversationId: 2, collaboration: { kind: "direct", members: ["a"], revision: 1 } }),
  makeTopic({ id: "one", conversationId: 3, collaboration: group }),
  makeTopic({ id: "two", conversationId: 4, collaboration: group }),
  makeTopic({ id: "item", conversationId: 5, collaboration: { ...group, kind: "item", parentId: "one" } }),
];
const row = { running: false, queued: false, unread: true };
const states = { root: row, one: row };
const source = { activeTopicId: "one", connected: true, subscriptionsReady: true, ticketsLoaded: true, conversationLoaded: true };
const run = (id: string, patch: Partial<ChatWork> = {}, card: Partial<TicketCardView> = {}) => makeTicket({
  id, chatWork: { topicId: "one", conversationId: 3, memberId: "a", runEpoch: 3, startedAt: 900, ...patch }, ...card,
});
const show = (tickets: TicketCardView[], current = "one", flags = {}) =>
  chatWorkState({ ...source, activeTopicId: current, tickets, ...flags }, topics, current, agents, states);

describe("conversation activity", () => {
  it("isolates direct work from groups, retaining unread flags and filtering the composer by exact conversation", () => {
    const groupRun = run("topic-member");
    const result = show([groupRun, makeTicket({ role: "kulo" })]);
    expect(result.activity).toEqual({ root: row, one: { ...row, working: true } });
    expect(result.activity.root).toBe(row);
    expect(result.members.map(m => m.ticketId)).toEqual(["topic-member"]);
    const direct = run("dm-job", { topicId: "dm", conversationId: 2 });
    const root = run("root-job", { topicId: "root", conversationId: 1, memberId: "kulo" });
    const privateWork = show([direct, root], "dm");
    expect(privateWork.activity.dm?.working).toBe(true);
    expect(privateWork.activity.root?.working).toBe(true);
    expect(privateWork.activity.one).toBe(row);
    expect(privateWork.connected).toBe(false);
    expect(privateWork.members).toEqual([]);
    expect(show([groupRun, direct, root], "two").members).toEqual([]);
  });

  it("shows item work in its parent portrait without moving stop controls into the parent", () => {
    const item = run("item-job", { topicId: "item", conversationId: 5 });
    expect(show([item]).activity.one?.working).toBe(true);
    expect(show([item]).members).toEqual([]);
    expect(show([item], "item").members[0]?.ticketId).toBe(item.id);
  });

  it("does not rely on busy, stale membership or cached ticket state", () => {
    const tickets = [run("live")];
    for (const flags of [{ connected: false }, { subscriptionsReady: false }, { ticketsLoaded: false }]) {
      expect(show(tickets, "one", flags)).toEqual({ connected: false, members: [], activity: states });
    }
    for (const flags of [{ conversationLoaded: false }, { activeTopicId: "two" }]) {
      expect(show(tickets, "one", flags).members).toEqual([]);
    }
    const invalid = [run("old", { conversationId: 12 }), run("removed", { memberId: "x" }),
      run("ended", {}, { status: "ready" }), run("hidden", {}, { resultReview: { state: "unavailable" } }),
      run("pending", {}, { status: "queued" }), run("cleanup", {}, { cleanupPending: true })];
    expect(show(invalid).activity).toBe(states);
    expect(show(invalid).members).toEqual([]);
  });

  it("pins exactly one run even with shared names, overlapping work and simultaneous work elsewhere", async () => {
    const first = run("oldest"), next = run("next", { startedAt: 1240 });
    const sameName = run("other", { memberId: "b", startedAt: 1400 });
    const elsewhere = run("different", { topicId: "two", conversationId: 4 });
    const result = show([next, sameName, first, elsewhere]);
    expect(result.members.map(m => [m.name, m.ticketId])).toEqual([["Neon", "oldest"], ["Neon", "other"]]);
    const send = vi.fn().mockResolvedValue({ ticketId: first.id });
    await stopChatWork(send, result.members[0]!);
    expect(send).toHaveBeenCalledExactlyOnceWith({
      type: "ticket.stop", ticketId: first.id, chatWork: first.chatWork, reason: "用户主动停止本次任务",
    });
    expect(show([next, sameName, elsewhere]).members[0]?.ticketId).toBe(next.id);
    send.mockRejectedValueOnce(new Error("stale"));
    await expect(stopChatWork(send, result.members[1]!)).rejects.toThrow("stale");
  });
});
