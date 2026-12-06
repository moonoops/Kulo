import type { ChatDisplayItem, LiveStreamState, TicketCardView, TopicSummary } from "@kulo/protocol";
import { describe, expect, it, vi } from "vitest";
import { makeTicket, makeTopic } from "../../../test/helpers/fixtures";
import { updateAgentTerminal, type AgentTerminalState } from "./agent-terminal-state";
import { conversationViewKey, deriveDraftTopicTitle, TopicDraftStore, type TopicDraftCreateOptions } from "./topic-drafts";
import { parseSeenTopicActivities, reconcileTopicActivity, topicNotifications, type SeenTopicActivities } from "./use-topic-activity";

const live = (patch: Partial<LiveStreamState> = {}): LiveStreamState => ({ busy: false, activeTools: [], queuedCount: 0, ...patch });
const msgs: ChatDisplayItem[] = [{ id: 1, role: "user", text: "检查项目" }, { id: 2, role: "assistant", text: "已检查" }];
const baseTicket = makeTicket({ id: "t", title: "检查项目", status: "running", originTopicId: "root" });
const texts = (s: AgentTerminalState) => s.entries.map((e) => e.text);

describe("updateAgentTerminal", () => {
  it("tracks running stages, dedups retries/tools, restores latest turn, and avoids topic-change false completion", () => {
    let s = updateAgentTerminal(null, {
      topicId: "root",
      messages: [{ id: 1, role: "user", text: "检查" }, { id: 2, role: "assistant", text: "", thinking: "检查项目结构" }],
      live: live({ busy: true, streamingThinking: "检查项目结构" }),
    });
    expect(texts(s)).toEqual(["开始执行", "思考中 · 检查项目结构"]);
    s = updateAgentTerminal(null, { topicId: "root", live: live({ busy: true, streamingThinking: "先检查" }) });
    const thinkId = s.entries.at(-1)!.id;
    s = updateAgentTerminal(s, { topicId: "root", live: live({ busy: true, streamingThinking: "先检查，再验证" }) });
    expect(s.entries.at(-1)).toMatchObject({ id: thinkId, text: "思考中 · 先检查，再验证" });

    const retry = { attempt: 1, at: 123 };
    s = updateAgentTerminal(null, {
      topicId: "root",
      messages: [{ id: 3, role: "assistant", text: "", toolCalls: [{ id: "a", name: "read", argsSummary: "" }] }],
      live: live({ busy: true, retrying: retry, activeTools: [{ callId: "a", name: "read", outputTail: "第一段" }] }),
    });
    s = updateAgentTerminal(s, { topicId: "root", live: live({ busy: true, retrying: retry, activeTools: [{ callId: "a", name: "read", outputTail: "第一段，新增" }] }) });
    expect(texts(s).filter((x) => x.startsWith("重试"))).toEqual(["重试 · 第 1 次"]);
    expect(texts(s).filter((x) => x === "调用工具 · read")).toHaveLength(1);
    expect(texts(s)).toContain("工具输出 · 第一段，新增");
    s = updateAgentTerminal(s, { topicId: "root", live: live() });
    expect(texts(s)).toContain("调用结束 · read");
    expect(s.entries.at(-1)).toMatchObject({ text: "执行完成", outcome: "completed" });
    expect(updateAgentTerminal(s, { topicId: "root", live: live() }).entries).toEqual(s.entries);

    const switched = updateAgentTerminal(updateAgentTerminal(null, { topicId: "old", live: live({ busy: true }) }), { topicId: "new", messages: msgs });
    expect(texts(switched)).not.toContain("执行完成");
    expect(switched.entries.every((e) => e.id.startsWith("new:"))).toBe(true);
  });

  it("distinguishes stop vs failure settlements, keeps stable ticket eventIds, and bounds journal/tools to 80", () => {
    for (const [reason, detail, expected] of [["aborted", undefined, "stopped"], ["model_error", "503", "failed"], ["aborted", "中断", "failed"]] as const) {
      const s = updateAgentTerminal(null, { topicId: "root", messages: msgs, live: live({ runFailure: { reason, detail } }) });
      expect(s.entries.at(-1)?.outcome).toBe(expected);
    }

    let tState = updateAgentTerminal(null, { topicId: "root", tickets: [baseTicket] });
    const ready: TicketCardView = { ...baseTicket, status: "ready", completedAt: 5, updatedAt: 6 };
    tState = updateAgentTerminal(tState, { topicId: "root", tickets: [ready] });
    expect(tState.entries.at(-1)).toMatchObject({ tone: "done", outcome: "completed", eventId: "ticket:t:completed:5" });
    tState = updateAgentTerminal(tState, { topicId: "root", tickets: [{ ...ready, userSummary: "补充", updatedAt: 7 }] });
    expect(tState.entries.at(-1)?.eventId).toBe("ticket:t:completed:5");
    tState = updateAgentTerminal(tState, { topicId: "root", tickets: [{ ...ready, status: "closed", updatedAt: 8 }] });
    expect(tState.entries.at(-1)).toMatchObject({ tone: "info", outcome: "closed", eventId: "ticket:t:closed:8" });

    let bounded: AgentTerminalState | null = null;
    for (let i = 0; i < 100; i++) {
      bounded = updateAgentTerminal(bounded, { topicId: "root", live: live({ busy: true, activeTools: [{ callId: `c-${i}`, name: "read" }] }) });
      bounded = updateAgentTerminal(bounded, { topicId: "root", live: live() });
    }
    expect(bounded!.entries).toHaveLength(80);
    expect(Object.keys(bounded!.tools)).toHaveLength(80);
    expect(bounded!.tools["c-0"]).toBeUndefined();
    expect(bounded!.tools["c-99"]?.ended).toBe(true);
  });
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("TopicDraftStore, deriveDraftTopicTitle, and conversationViewKey", () => {
  const setup = (create: (o: TopicDraftCreateOptions) => Promise<TopicSummary> = async (o) => makeTopic({ id: "saved", projectId: o.projectId, title: o.title ?? "新对话" })) => {
    const onSaved = vi.fn();
    const createTopic = vi.fn(create);
    return { store: new TopicDraftStore({ create: createTopic, onSaved }), createTopic, onSaved };
  };

  it("reuses scoped drafts, deduplicates in-flight saves, handles retries, and prunes missing projects", async () => {
    const req = deferred<TopicSummary>();
    const { store, createTopic, onSaved } = setup(() => req.promise);
    const local = store.start("project-one", "新对话");
    store.leave();
    expect(store.start("project-one", "Renamed").id).toBe(local.id);

    const sending = store.ensure(local.id, { title: "排查连接", draft: true });
    expect(store.ensure(local.id)).toBe(sending);
    await Promise.resolve();
    expect(createTopic).toHaveBeenCalledExactlyOnceWith({ projectId: "project-one", title: "排查连接", draft: true });
    const saved = makeTopic({ id: "real-1", projectId: "project-one", title: "排查连接" });
    req.resolve(saved);
    await expect(sending).resolves.toBe(saved);
    expect(onSaved).toHaveBeenCalledExactlyOnceWith(local.id, saved, true);
    expect(store.draftTopicId(saved.id)).toBe(local.id);
    expect(store.start("project-one").id).not.toBe(local.id);

    const failReq = deferred<TopicSummary>();
    const { store: s2 } = setup(() => failReq.promise);
    const d1 = s2.start("gone");
    expect(s2.pruneMissingProjects(new Set(["alive"]))).toBe(true);
    expect(s2.isLocal(d1.id)).toBe(false);
    const d2 = s2.start();
    const flight = s2.ensure(d2.id);
    expect(() => s2.discard(d2.id)).toThrow("still in progress");
    failReq.reject(new Error("offline"));
    await expect(flight).rejects.toThrow("offline");
    s2.discard(d2.id);
    await expect(s2.ensure(d2.id)).rejects.toThrow("no longer available");
  });

  it("derives draft titles and stable conversationViewKeys", () => {
    expect(deriveDraftTopicTitle("   \n  ")).toBeUndefined();
    expect(deriveDraftTopicTitle("@ticket:t-1  帮我排查登录\n第二行")).toBe("帮我排查登录");
    expect(deriveDraftTopicTitle("12345678901234567890")).toBe("123456789012345678…");
    expect(deriveDraftTopicTitle("", ["architecture-diagram.png"])).toBe("architecture-diagr…");
    expect(conversationViewKey("root", "topic:root", 5)).toBe("topic:root:5");
    expect(conversationViewKey("topic-42", "topic:local-topic:abc", 42)).toBe("topic:local-topic:abc");
  });
});

describe("reconcileTopicActivity and topicNotifications", () => {
  const topics: TopicSummary[] = [
    makeTopic({ id: "root", title: "Kulo" }),
    makeTopic({ id: "project-topic", projectId: "project", conversationId: 2, title: "项目讨论" }),
  ];
  const task = makeTicket({ id: "task", title: "任务", status: "running", originTopicId: "project-topic" });
  const act = (id: number, busy = false) => ({ busy, queuedCount: 0, lastAssistantMessageId: id });

  it("tracks running, unread persistence across restart, proactive bumps, and recovery/notification scoping", () => {
    const recovering: TicketCardView = { ...task, status: "failed", recovery: { state: "recovering", attempts: 1, startedAt: 1, deadlineAt: 100 } };
    expect(reconcileTopicActivity({ topics, tickets: [recovering], topicActivities: {}, seen: {} }).states["project-topic"]).toEqual({ running: true, queued: false, unread: false });
    expect(topicNotifications([recovering, { ...recovering, id: "c", cleanupPending: true }], "project-topic")).toEqual({ failureCount: 0, attentionCount: 1 });

    const base = reconcileTopicActivity({ topics, tickets: [], topicActivities: { root: act(8), "project-topic": act(12) }, seen: {} }).seen;
    const partial = reconcileTopicActivity({ topics, tickets: [], topicActivities: { root: act(10, true) }, seen: base, readableTopicId: "root" });
    expect(partial.seen.root).toMatchObject({ assistant: 10, settled: 8 });
    expect(reconcileTopicActivity({ topics, tickets: [], topicActivities: { root: act(10) }, seen: partial.seen }).states.root?.unread).toBe(true);

    const replied = reconcileTopicActivity({ topics, tickets: [], topicActivities: { "project-topic": act(14) }, seen: base, readableTopicId: "root" });
    expect(replied.states["project-topic"]?.unread).toBe(true);
    const reloaded = reconcileTopicActivity({ topics, tickets: [], topicActivities: {}, seen: parseSeenTopicActivities(JSON.stringify(replied.seen)), readableTopicId: "root" });
    expect(reloaded.states["project-topic"]).toEqual({ running: false, queued: false, unread: true });
    expect(reconcileTopicActivity({ topics, tickets: [], topicActivities: { "project-topic": act(14) }, seen: reloaded.seen, readableTopicId: "project-topic" }).states["project-topic"]?.unread).toBe(false);

    const proactive = makeTopic({ id: "p-1", origin: "proactive", proactiveSeq: 1 });
    const first = reconcileTopicActivity({ topics: [...topics, proactive], tickets: [], topicActivities: { "p-1": act(20) }, seen: {}, readableTopicId: "root" });
    expect(first.states["p-1"]?.unread).toBe(true);
    const opened = reconcileTopicActivity({ topics: [...topics, proactive], tickets: [], topicActivities: { "p-1": act(20) }, seen: first.seen, readableTopicId: "p-1" });
    expect(opened.states["p-1"]?.unread).toBe(false);
    const bumped = reconcileTopicActivity({ topics: [...topics, { ...proactive, proactiveSeq: 2 }], tickets: [], topicActivities: { "p-1": act(20) }, seen: opened.seen, readableTopicId: "root" });
    expect(bumped.states["p-1"]?.unread).toBe(true);

    for (const bad of ["null", "[]", "{", '{"root":{"assistant":"bad","settled":0,"tasks":{}}}']) {
      expect(parseSeenTopicActivities(bad)).toEqual({});
    }
    const seen: SeenTopicActivities = { removed: { assistant: 1, settled: 1, tasks: {} } };
    expect(reconcileTopicActivity({ topics: [], tickets: [], topicActivities: {}, seen }).seen).toBe(seen);
    expect(reconcileTopicActivity({ topics, tickets: [], topicActivities: {}, seen }).seen.removed).toBeUndefined();

    expect(topicNotifications([
      { ...task, status: "failed" },
      { ...task, id: "u", status: "waiting", waiting: { reason: "user", since: 1 } },
      { ...task, id: "e", status: "waiting", waiting: { reason: "env", since: 1 } },
      { ...task, id: "b", status: "blocked" },
      { ...task, id: "r", originTopicId: undefined, status: "failed" },
    ], "project-topic")).toEqual({ failureCount: 1, attentionCount: 2 });
  });
});
