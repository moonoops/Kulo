import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ChatDisplayItem, LiveStreamState, TicketCardView, TopicSummary } from "@kulo/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeTicket, makeTopic } from "../../../test/helpers/fixtures";
import { deferred } from "../../../test/helpers/react-harness";
import { expectContains, renderHtml as ssr } from "../../../test/helpers/ssr-harness";
import * as composerAttention from "../../components/use-composer-attention";
import * as voiceContext from "../voice/voice-context";
import { AgentProfileCard, AgentTerminal, CompanionCompletionTracker, agentProfileActivity, agentProfileCompletions,
  useAgentCompanion, type CompanionCompletionSnapshot, } from "./agent-terminal";
import { updateAgentTerminal, type AgentTerminalEntry, type AgentTerminalState } from "./agent-terminal-state";
import { TopicDraftStore, conversationViewKey, deriveDraftTopicTitle, type TopicDraftCreateOptions } from "./topic-drafts";
import { parseSeenTopicActivities, reconcileTopicActivity, topicNotifications, type SeenTopicActivities } from "./use-topic-activity";

const live = (patch: Partial<LiveStreamState> = {}): LiveStreamState => ({ busy: false, activeTools: [], queuedCount: 0, ...patch});
const ticket = (patch: Partial<TicketCardView> = {}) =>
  makeTicket({ id: "task", title: "检查项目", status: "running", originTopicId: "root", ...patch });

afterEach(() => vi.restoreAllMocks());

describe("AgentProfileCard, AgentTerminal, and layout CSS", () => {
  const css = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "agent-terminal.css"), "utf8");

  it("renders identity card, offline main chat, call states, and layered grid CSS", () => {
    const card = ssr(
      <AgentProfileCard agentName="Kulo" connected activity={{ state: "idle", label: "等待任务" }} selected onOpenChat={vi.fn()} />,
    );
    const buttons = card.match(/<button\b[\s\S]*?<\/button>/g) ?? [];
    expect(buttons).toHaveLength(2);
    expect(buttons[0]).toContain('aria-label="更换 Kulo 形象"');
    expect(buttons[1]).toContain('aria-label="Kulo 主会话"');
    expect(buttons[1]).toContain('aria-current="page"');
    expect(card).toContain("在线");

    vi.spyOn(voiceContext, "useVoiceWorkspace").mockReturnValue(null);
    const offline = ssr(
      <AgentTerminal agentName="Kulo" connected={false} entries={[]} onAgentClick={vi.fn()} onOpenCallTopic={vi.fn()} />,);
    expect(offline).toContain("重连中");
    expect(offline).not.toContain('disabled=""');

    for (const recordingActive of [true, false]) {
      const ctx = { recordingActive, loading: false, snapshot: null,
        call: {
          call: {
            target: { topicId: "root", title: "与 Kulo 对话" },
            state: "ended", muted: false, minimized: false, captionsEnabled: false, captions: [],
          },
          start: vi.fn(), hangup: vi.fn(), minimize: vi.fn(),
          expand: vi.fn(), toggleMute: vi.fn(), toggleCaptions: vi.fn(),
        },
      } as unknown as voiceContext.VoiceWorkspace;
      vi.spyOn(voiceContext, "useVoiceWorkspace").mockReturnValue(ctx);
      const html = ssr(<AgentTerminal agentName="Kulo" connected entries={[]} onAgentClick={vi.fn()} onOpenCallTopic={vi.fn()} />);
      expect(html.match(/<button\b[^>]*aria-label="重新通话"[^>]*>/)?.[0]?.includes('disabled=""')).toBe(recordingActive);
    }

    vi.spyOn(voiceContext, "useVoiceWorkspace").mockReturnValue({
      recordingActive: false,
      loading: false,
      snapshot: null,
      call: {
        call: {
          target: { topicId: "root", title: "与 Kulo 对话" },
          state: "ended", muted: false, minimized: false, captionsEnabled: false, captions: [], error: "连接已断开",
        },
      },
    } as unknown as voiceContext.VoiceWorkspace);
    const errHtml = ssr(<AgentTerminal agentName="Kulo" connected entries={[]} onAgentClick={vi.fn()} onOpenCallTopic={vi.fn()} />);
    expectContains(errHtml, 'data-calling="false"', 'data-state="error"');
    expect(errHtml).not.toContain("连接已断开");

    vi.spyOn(voiceContext, "useVoiceWorkspace").mockReturnValue({
      call: {
        call: {
          target: { topicId: "design", title: "界面设计" },
          state: "speaking", startedAt: Date.now(), muted: false, minimized: false, captionsEnabled: true, captions: [],
        },
      },
    } as unknown as voiceContext.VoiceWorkspace);
    const activeCall = ssr(
      <AgentTerminal agentName="Kulo" connected entries={[]} mainChatSelected onAgentClick={vi.fn()} onOpenCallTopic={vi.fn()} />,
    );
    expectContains(activeCall, "界面设计", 'data-state="speaking"');

    expect(css).toMatch(/\.kulo-agent-profile-header\s*\{[^}]*\bdisplay:\s*grid\b/);
    expect(css).toMatch(/\.kulo-agent-profile-header\s*>\s*\.kulo-cat-picker-trigger\s*\{[^}]*\bz-index:\s*1\b/);
    expect(css).toContain("padding-inline-start: calc(var(--kulo-space-3) * 2 + 64px)");
    expect(css).toContain('.kulo-agent-profile-header:has(> .kulo-agent-profile-overview[data-hovered="true"])');
    expect(css).not.toMatch(/\.kulo-agent-profile-header:has\([^)]*kulo-cat-picker-trigger/);
  });
});

describe("agentProfileActivity, useAgentCompanion, and CompanionCompletionTracker", () => {
  const entry = (patch: Partial<AgentTerminalEntry> = {}): AgentTerminalEntry => ({
    id: "root:3", text: "执行完成", tone: "done", outcome: "completed", eventId: "root:3:completed", eventAt: 10, ...patch,
  });
  const snap = (patch: Partial<CompanionCompletionSnapshot> = {}): CompanionCompletionSnapshot => ({
    scope: "root", connected: true, live: live(), tickets: [], entries: [], ...patch,
  });

  it("prioritizes connectivity, foreground work, actionable attention, passive waits, and completions", () => {
    const task = ticket({ id: "other", title: "核对文档", originTopicId: "another-topic" });
    expect(agentProfileActivity({ connected: false, live: live({ busy: true }), tickets: [task], entries: [] }))
      .toMatchObject({ state: "offline" });
    expect(agentProfileActivity({ connected: true, live: live({ busy: true, activeTools: [{ callId: "r", name: "read" }] }), tickets: [], entries: [] }))
      .toMatchObject({ state: "working", detail: "read" });
    expect(agentProfileActivity({ connected: true, live: live({ busy: true, streamingText: "回复中" }), tickets: [], entries: [] }))
      .toMatchObject({ state: "speaking" });
    expect(agentProfileActivity({ connected: true, live: live({ busy: true, streamingText: "文字" }), replyActive: false, tickets: [], entries: [] }))
      .toMatchObject({ state: "thinking" });
    expect(agentProfileActivity({ connected: true, live: live({ busy: true, retrying: { attempt: 1, at: 1 } }), tickets: [], entries: [] }))
      .toMatchObject({ state: "idle", label: "正在重试" });
    expect(agentProfileActivity({
      connected: true,
      tickets: [{ ...task, status: "failed", recovery: { state: "recovering", attempts: 1, startedAt: 1, deadlineAt: 100 } }],
      entries: [],
    })).toMatchObject({ state: "working", label: "恢复中" });
    expect(agentProfileActivity({
      connected: true,
      tickets: [task, { ...task, id: "w", status: "waiting", waiting: { reason: "user", since: 1 } }],
      entries: [],
    })).toMatchObject({ state: "waiting", label: "等待确认" });
    expect(agentProfileActivity({ connected: true, tickets: [{ ...task, status: "blocked" }], entries: [] }))
      .toMatchObject({ state: "waiting", label: "需要处理" });
    expect(agentProfileActivity({ connected: true, tickets: [{ ...task, status: "ready", cleanupPending: true }], entries: [] }))
      .toMatchObject({ state: "waiting", label: "清理待确认" });
    expect(agentProfileActivity({ connected: true, tickets: [], live: live({ runFailure: { reason: "aborted" } }), entries: [entry()] }))
      .toMatchObject({ state: "idle", label: "已停止" });
    expect(agentProfileActivity({ connected: true, tickets: [], live: live({ runFailure: { reason: "aborted", detail: "中断" } }), entries: [] }))
      .toMatchObject({ state: "error", tone: "danger" });

    for (const [reason, label] of [
      [undefined, "等待中"], ["env", "等待设备"], ["time", "等待时间"],
      ["external", "等待外部结果"], ["project", "等待项目"], ["connection", "等待连接"],
    ] as const) {
      expect(agentProfileActivity({
        connected: true,
        tickets: [{ ...task, status: "waiting", waiting: reason ? { reason, since: 1 } : undefined }],
        entries: [],
      })).toMatchObject({ state: "idle", label });
    }
    for (const bad of [{ id: "c", tone: "done" as const, outcome: "closed" as const, text: "x" }, { id: "l", tone: "done" as const, text: "x" }]) {
      expect(agentProfileActivity({ connected: true, tickets: [], entries: [bad] })).toMatchObject({ state: "idle" });
    }

    const ready = { ...task, status: "ready" as const, completedAt: 20, updatedAt: 30 };
    expect(agentProfileActivity({ connected: true, tickets: [ready], entries: [entry({ eventAt: 10 })] }))
      .toMatchObject({ state: "success", eventId: "ticket:other:completed:20" });
    expect(agentProfileCompletions({ tickets: [ready], entries: [entry({ eventAt: 10 })] }).map((c) => c.eventId))
      .toEqual(["ticket:other:completed:20", "root:3:completed"]);
  });

  it("keeps call and recording states separate from focused composer attention", () => {
    const input = {} as HTMLTextAreaElement;
    vi.spyOn(composerAttention, "useComposerAttention").mockReturnValue(input);
    const probe = (voice: voiceContext.VoiceWorkspace | null, connected = true) => {
      let out!: ReturnType<typeof useAgentCompanion>;
      const Probe = () => {
        out = useAgentCompanion({ scope: "root", connected, tickets: [], entries: [], voice });
        return null;
      };
      ssr(<Probe />);
      return out;
    };
    expect(probe(null)).toMatchObject({ activity: { state: "listening" }, attentionTarget: input });
    expect(probe(null, false)).toMatchObject({ activity: { state: "offline" }, attentionTarget: null });
    expect(probe({ call: { call: null }, recordingActive: true } as unknown as voiceContext.VoiceWorkspace))
      .toMatchObject({ activity: { state: "listening" }, attentionTarget: null });
    for (const [state, muted, expected] of [
      ["listening", false, "listening"],
      ["listening", true, "idle"],
      ["speaking", false, "speaking"],
      ["working", false, "thinking"],
      ["reconnecting", false, "idle"],
    ] as const) {
      expect(probe({ call: { call: { state, muted } }, recordingActive: false } as unknown as voiceContext.VoiceWorkspace))
        .toMatchObject({ activity: { state: expected }, attentionTarget: null });
    }
    expect(probe({ call: { call: { state: "ended", error: "lost" } } } as unknown as voiceContext.VoiceWorkspace))
      .toMatchObject({ activity: { state: "error" }, attentionTarget: null });
  });

  it.each(["queued", "running", "pausing", "waiting", "blocked"] as const)(
    "celebrates observed %s task becoming ready once",
    (status) => {
      const tracker = new CompanionCompletionTracker(snap({ tickets: [ticket({ status })] }));
      const ready = snap({ tickets: [ticket({ status: "ready", completedAt: 20 })] });
      expect(tracker.observe(ready)).toEqual({ eventId: "ticket:task:completed:20", reset: false });
      expect(tracker.observe(ready)).toEqual({ reset: false });
    },
  );

  it("baselines history, ignores settled/aborted/offline work, and handles live and scope resets", () => {
    const older = ticket({ id: "old", status: "ready", completedAt: 5 });
    const newer = ticket({ id: "new", status: "ready", completedAt: 10 });
    const base = new CompanionCompletionTracker(snap({ tickets: [older, newer], entries: [entry()] }));
    expect(base.observe(snap({ tickets: [older] }))).toEqual({ reset: false });
    expect(base.observe(snap({ tickets: [older, { ...newer, updatedAt: 50, userSummary: "编辑" }] }))).toEqual({ reset: false });

    const liveTracker = new CompanionCompletionTracker(snap({ live: live({ busy: true }) }));
    expect(liveTracker.observe(snap({ live: undefined }))).toEqual({ reset: false });
    expect(liveTracker.observe(snap())).toEqual({ reset: false });
    expect(liveTracker.observe(snap({ entries: [entry()] }))).toEqual({ eventId: "root:3:completed", reset: false });
    expect(liveTracker.observe(snap({ entries: [entry()] }))).toEqual({ reset: false });

    const failTracker = new CompanionCompletionTracker(snap({ live: live({ busy: true }) }));
    expect(failTracker.observe(snap({ live: live({ runFailure: { reason: "aborted" } }) }))).toEqual({ reset: false });
    expect(failTracker.observe(snap({ entries: [entry()] }))).toEqual({ reset: false });

    const scopeTracker = new CompanionCompletionTracker(snap({ live: live({ busy: true }), tickets: [ticket()] }));
    expect(scopeTracker.observe(snap({ scope: "other", tickets: [ticket({ status: "ready", completedAt: 20 })], entries: [entry()] })))
      .toEqual({ reset: true });
    expect(scopeTracker.observe(snap({ scope: "other", connected: false }))).toEqual({ reset: true });
    expect(scopeTracker.observe(snap({ scope: "other", connected: true, tickets: [ticket({ status: "ready", completedAt: 25 })] })))
      .toEqual({ reset: true });
    expect(scopeTracker.observe(snap({ scope: "other", connected: true, tickets: [ticket()] }))).toEqual({ reset: false });
    expect(scopeTracker.observe(snap({ scope: "other", connected: true, tickets: [ticket({ status: "ready", completedAt: 30 })] })))
      .toEqual({ eventId: "ticket:task:completed:30", reset: false });
  });
});

describe("updateAgentTerminal, TopicDraftStore, and topic activity", () => {
  const msgs: ChatDisplayItem[] = [{ id: 1, role: "user", text: "检查项目" }, { id: 2, role: "assistant", text: "已检查" }];
  const baseTicket = ticket({ id: "t" });
  const texts = (s: AgentTerminalState) => s.entries.map((e) => e.text);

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
    s = updateAgentTerminal(s, {
      topicId: "root",
      live: live({ busy: true, retrying: retry, activeTools: [{ callId: "a", name: "read", outputTail: "第一段，新增" }] }),
    });
    expect(texts(s).filter((x) => x.startsWith("重试"))).toEqual(["重试 · 第 1 次"]);
    expect(texts(s).filter((x) => x === "调用工具 · read")).toHaveLength(1);
    expect(texts(s)).toContain("工具输出 · 第一段，新增");
    s = updateAgentTerminal(s, { topicId: "root", live: live() });
    expect(texts(s)).toContain("调用结束 · read");
    expect(s.entries.at(-1)).toMatchObject({ text: "执行完成", outcome: "completed" });
    expect(updateAgentTerminal(s, { topicId: "root", live: live() }).entries).toEqual(s.entries);

    const switched = updateAgentTerminal(
      updateAgentTerminal(null, { topicId: "old", live: live({ busy: true }) }),
      { topicId: "new", messages: msgs },
    );
    expect(texts(switched)).not.toContain("执行完成");
    expect(switched.entries.every((e) => e.id.startsWith("new:"))).toBe(true);
  });

  it("distinguishes stop vs failure settlements, keeps stable ticket eventIds, and bounds journal/tools to 80", () => {
    for (const [reason, detail, expected] of [
      ["aborted", undefined, "stopped"],
      ["model_error", "503", "failed"],
      ["aborted", "中断", "failed"],
    ] as const) {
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

  const setupStore = (
    create: (o: TopicDraftCreateOptions) => Promise<TopicSummary> = async (o) =>
      makeTopic({ id: "saved", projectId: o.projectId, title: o.title ?? "新对话" }),
  ) => {
    const onSaved = vi.fn();
    const createTopic = vi.fn(create);
    return { store: new TopicDraftStore({ create: createTopic, onSaved }), createTopic, onSaved };
  };

  it("reuses scoped drafts, deduplicates in-flight saves, handles retries, and prunes missing projects", async () => {
    const req = deferred<TopicSummary>();
    const { store, createTopic, onSaved } = setupStore(() => req.promise);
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
    const { store: s2 } = setupStore(() => failReq.promise);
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

  it("tracks running, unread persistence across restart, proactive bumps, and recovery/notification scoping", () => {
    const topics: TopicSummary[] = [
      makeTopic({ id: "root", title: "Kulo" }),
      makeTopic({ id: "project-topic", projectId: "project", conversationId: 2, title: "项目讨论" }),
    ];
    const task = makeTicket({ id: "task", title: "任务", status: "running", originTopicId: "project-topic" });
    const act = (id: number, busy = false) => ({ busy, queuedCount: 0, lastAssistantMessageId: id });

    const recovering: TicketCardView = {
      ...task, status: "failed", recovery: { state: "recovering", attempts: 1, startedAt: 1, deadlineAt: 100 },
    };
    expect(reconcileTopicActivity({ topics, tickets: [recovering], topicActivities: {}, seen: {} }).states["project-topic"])
      .toEqual({ running: true, queued: false, unread: false });
    expect(topicNotifications([recovering, { ...recovering, id: "c", cleanupPending: true }], "project-topic"))
      .toEqual({ failureCount: 0, attentionCount: 1 });

    const base = reconcileTopicActivity({ topics, tickets: [], topicActivities: { root: act(8), "project-topic": act(12) }, seen: {} }).seen;
    const partial = reconcileTopicActivity({
      topics, tickets: [], topicActivities: { root: act(10, true) }, seen: base, readableTopicId: "root",
    });
    expect(partial.seen.root).toMatchObject({ assistant: 10, settled: 8 });
    expect(reconcileTopicActivity({ topics, tickets: [], topicActivities: { root: act(10) }, seen: partial.seen }).states.root?.unread)
      .toBe(true);

    const replied = reconcileTopicActivity({
      topics, tickets: [], topicActivities: { "project-topic": act(14) }, seen: base, readableTopicId: "root",
    });
    expect(replied.states["project-topic"]?.unread).toBe(true);
    const reloaded = reconcileTopicActivity({
      topics, tickets: [], topicActivities: {},
      seen: parseSeenTopicActivities(JSON.stringify(replied.seen)), readableTopicId: "root",
    });
    expect(reloaded.states["project-topic"]).toEqual({ running: false, queued: false, unread: true });
    expect(
      reconcileTopicActivity({
        topics, tickets: [], topicActivities: { "project-topic": act(14) },
        seen: reloaded.seen, readableTopicId: "project-topic",
      }).states["project-topic"]?.unread,
    ).toBe(false);

    const proactive = makeTopic({ id: "p-1", origin: "proactive", proactiveSeq: 1 });
    const first = reconcileTopicActivity({
      topics: [...topics, proactive], tickets: [], topicActivities: { "p-1": act(20) }, seen: {}, readableTopicId: "root",
    });
    expect(first.states["p-1"]?.unread).toBe(true);
    const opened = reconcileTopicActivity({
      topics: [...topics, proactive], tickets: [], topicActivities: { "p-1": act(20) }, seen: first.seen, readableTopicId: "p-1",
    });
    expect(opened.states["p-1"]?.unread).toBe(false);
    const bumped = reconcileTopicActivity({
      topics: [...topics, { ...proactive, proactiveSeq: 2 }], tickets: [],
      topicActivities: { "p-1": act(20) }, seen: opened.seen, readableTopicId: "root",
    });
    expect(bumped.states["p-1"]?.unread).toBe(true);

    for (const bad of ["null", "[]", "{", '{"root":{"assistant":"bad","settled":0,"tasks":{}}}']) {
      expect(parseSeenTopicActivities(bad)).toEqual({});
    }
    const seen: SeenTopicActivities = { removed: { assistant: 1, settled: 1, tasks: {} } };
    expect(reconcileTopicActivity({ topics: [], tickets: [], topicActivities: {}, seen }).seen).toBe(seen);
    expect(reconcileTopicActivity({ topics, tickets: [], topicActivities: {}, seen }).seen.removed).toBeUndefined();

    expect(
      topicNotifications(
        [
          { ...task, status: "failed" },
          { ...task, id: "u", status: "waiting", waiting: { reason: "user", since: 1 } },
          { ...task, id: "e", status: "waiting", waiting: { reason: "env", since: 1 } },
          { ...task, id: "b", status: "blocked" },
          { ...task, id: "r", originTopicId: undefined, status: "failed" },
        ],
        "project-topic",
      ),
    ).toEqual({ failureCount: 1, attentionCount: 2 });
  });
});
