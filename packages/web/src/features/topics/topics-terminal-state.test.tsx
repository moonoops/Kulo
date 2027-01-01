import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type * as P from "@kulo/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { eq, is, len, makeTicket, makeTopic, mo, rej, thr } from "../../../test/helpers/fixtures";
import { deferred } from "../../../test/helpers/react-harness";
import { has, ssr } from "../../../test/helpers/ssr-harness";
import * as composerAttention from "../../components/use-composer-attention";
import * as voiceContext from "../voice/voice-context";
import * as at from "./agent-terminal";
import { updateAgentTerminal, type AgentTerminalEntry, type AgentTerminalState } from "./agent-terminal-state";
import * as td from "./topic-drafts";
import { parseSeenTopicActivities, reconcileTopicActivity, topicNotifications, type SeenTopicActivities } from "./use-topic-activity";

const live = (p: Partial<P.LiveStreamState> = {}): P.LiveStreamState => ({ busy: false, activeTools: [], queuedCount: 0, ...p });
const ticket = (p: Partial<P.TicketCardView> = {}) =>
  makeTicket({ id: "task", title: "检查项目", status: "running", originTopicId: "root", ...p });
const callCtx = (call: unknown, recordingActive = false) =>
  ({ recordingActive, loading: false, snapshot: null, call: { call } }) as unknown as voiceContext.VoiceWorkspace;
const mockVoice = (v: voiceContext.VoiceWorkspace | null) => vi.spyOn(voiceContext, "useVoiceWorkspace").mockReturnValue(v);

afterEach(() => vi.restoreAllMocks());

describe("AgentProfileCard, AgentTerminal, and layout CSS", () => {
  const css = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "agent-terminal.css"), "utf8");
  const rTerm = (mainChatSelected = false, connected = true) => ssr(
    <at.AgentTerminal agentName="Kulo" connected={connected} entries={[]}
      mainChatSelected={mainChatSelected} onAgentClick={vi.fn()} onOpenCallTopic={vi.fn()} />,
  );

  it("limits Kulo's avatar activity to its own conversation while keeping connection and notice labels", () => {
    mockVoice(null);
    const view = (working: boolean, connected = true) => ssr(
      <at.AgentTerminal agentName="Kulo" connected={connected} working={working} assistantNotice="attention"
        activityScope="group" tickets={[ticket({ originTopicId: "group" }),
          ticket({ id: "assignment", role: "", originTopicId: undefined, chatWork: {
            topicId: "group", memberId: "a", conversationId: 2, runEpoch: 1, startedAt: 1,
          } })]} entries={[]} live={live({ busy: true })}
        onAgentClick={vi.fn()} onOpenCallTopic={vi.fn()} />,
    );
    has(view(false), ['data-state="idle"', 'data-ring="attention"'], ['data-working="true"', "正在工作"]);
    has(view(true), ['data-ring="attention"', 'aria-label="Kulo 主会话，有待处理事项，正在工作"', "在线", "kulo-topic-attention", ">?<"]);
    has(view(true, false), ["重连中", 'data-disconnected="true"'], ['data-working="true"', 'data-ring="', "正在工作"]);
  });

  it("renders identity card, offline main chat, call states, layered grid CSS", () => {
    const card = ssr(
      <at.AgentProfileCard agentName="Kulo" connected activity={{ state: "idle", label: "等待任务" }} selected onOpenChat={vi.fn()} />,
    );
    const buttons = card.match(/<button\b[\s\S]*?<\/button>/g) ?? [];
    len(buttons, 2);
    has(buttons[0]!, ['aria-label="更换 Kulo 形象"']);
    has(buttons[1]!, ['aria-label="Kulo 主会话"', 'aria-current="page"']);
    has(card, ["在线"]);

    mockVoice(null);
    has(rTerm(false, false), ["重连中"], ['disabled=""']);

    const call0 = {
      target: { topicId: "root", title: "与 Kulo 对话" }, state: "ended",
      muted: false, minimized: false, captionsEnabled: false, captions: [],
    };
    for (const recActive of [true, false]) {
      mockVoice({
        recordingActive: recActive, loading: false, snapshot: null,
        call: { call: call0, start: vi.fn(), hangup: vi.fn(), minimize: vi.fn(), expand: vi.fn(), toggleMute: vi.fn(), toggleCaptions: vi.fn() },
      } as unknown as voiceContext.VoiceWorkspace);
      is(rTerm().match(/<button\b[^>]*aria-label="重新通话"[^>]*>/)?.[0]?.includes('disabled=""'), recActive);
    }

    mockVoice(callCtx({ ...call0, error: "连接已断开" }));
    has(rTerm(), ['data-calling="false"', 'data-state="error"'], ["连接已断开"]);

    mockVoice(callCtx({
      target: { topicId: "design", title: "界面设计" }, state: "speaking",
      startedAt: Date.now(), muted: false, minimized: false, captionsEnabled: true, captions: [],
    }));
    has(rTerm(true), ["界面设计", 'data-state="speaking"', 'data-call-view="audio"', "正在说话"]);
    mockVoice(callCtx({ ...call0, state: "listening", live: { standby: true, mode: "voice" } }));
    has(rTerm(), ["待机中", "说话即可唤醒"], ["正在聆听"]);
    mockVoice(callCtx({ ...call0, state: "listening", muted: true }));
    has(rTerm(), ["麦克风已静音"], ["正在聆听"]);
    mockVoice(callCtx({ ...call0, state: "connecting", video: { camera: true, screen: false, busy: true, pending: "camera" } }));
    const dialingVideo = rTerm();
    has(dialingVideo, ['data-call-view="video"', "正在连接视频通话"], ['data-call-view="audio"', "连接中…", 'role="timer"', 'title="与 Kulo 对话"']);
    expect(dialingVideo.match(/正在连接视频通话/g)).toHaveLength(1);
    mockVoice(callCtx({ ...call0, state: "listening", video: { source: "camera", stream: {}, camera: true, busy: false } }));
    has(rTerm(), ['data-call-view="video"', 'aria-label="摄像头预览"'], ['data-call-view="audio"']);

    expect(css).toMatch(/\.kulo-agent-profile-header\s*\{[^}]*\bdisplay:\s*grid\b/);
    expect(css).toMatch(/\.kulo-agent-profile-header\s*>\s*\.kulo-cat-picker-trigger\s*\{[^}]*\bz-index:\s*1\b/);
    has(css, [
      "margin-inline-start: var(--profile-inset)",
      "padding-inline-start: calc(var(--profile-inset) * 2 + var(--profile-trigger))",
      '.kulo-agent-profile-header:has(> .kulo-agent-profile-overview[data-hovered="true"])',
    ]);
    expect(css).not.toMatch(/\.kulo-agent-profile-header:has\([^)]*kulo-cat-picker-trigger/);
  });
});

describe("agentProfileActivity, useAgentCompanion, and CompanionCompletionTracker", () => {
  const entry = (p: Partial<AgentTerminalEntry> = {}): AgentTerminalEntry => ({
    id: "root:3", text: "执行完成", tone: "done", outcome: "completed", eventId: "root:3:completed", eventAt: 10, ...p,
  });
  const snap = (p: Partial<at.CompanionCompletionSnapshot> = {}): at.CompanionCompletionSnapshot =>
    ({ scope: "root", connected: true, live: live(), tickets: [], entries: [], ...p });

  it("prioritizes connectivity, work, attention, passive waits, completions", () => {
    const task = ticket({ id: "other", title: "核对文档", originTopicId: "another-topic" });
    const act = (p: Partial<Parameters<typeof at.agentProfileActivity>[0]>) =>
      at.agentProfileActivity({ connected: true, tickets: [], entries: [], ...p });

    for (const [inp, want] of [
      [{ connected: false, live: live({ busy: true }), tickets: [task] }, { state: "offline" }],
      [{ live: live({ busy: true, activeTools: [{ callId: "r", name: "read" }] }) }, { state: "working", detail: "read" }],
      [{ live: live({ busy: true, streamingText: "回复中" }) }, { state: "speaking" }],
      [{ live: live({ busy: true, streamingText: "文字" }), replyActive: false }, { state: "thinking" }],
      [{ live: live({ busy: true, retrying: { attempt: 1, at: 1 } }) }, { state: "idle", label: "正在重试" }],
      [{ tickets: [{
        ...task, status: "failed" as const,
        recovery: { state: "recovering" as const, attempts: 1, startedAt: 1, deadlineAt: 100 },
      }] }, { state: "working", label: "恢复中" }],
      [{ tickets: [
        task, { ...task, id: "w", status: "waiting" as const, waiting: { reason: "user" as const, since: 1 } },
      ] }, { state: "waiting", label: "等待确认" }],
      [{ tickets: [{ ...task, status: "blocked" as const }] }, { state: "waiting", label: "需要处理" }],
      [{ tickets: [{ ...task, status: "ready" as const, cleanupPending: true }] }, { state: "waiting", label: "清理待确认" }],
      [{ live: live({ runFailure: { reason: "aborted" } }), entries: [entry()] }, { state: "idle", label: "已停止" }],
      [{ live: live({ runFailure: { reason: "aborted", detail: "中断" } }) }, { state: "error", tone: "danger" }],
      [{ entries: [{ id: "c", tone: "done" as const, outcome: "closed" as const, text: "x" }] }, { state: "idle" }],
      [{ entries: [{ id: "l", tone: "done" as const, text: "x" }] }, { state: "idle" }],
    ] as Array<[Parameters<typeof act>[0], Record<string, unknown>]>) mo(act(inp), want);

    for (const [reason, label] of [
      [undefined, "等待中"], ["env", "等待设备"], ["time", "等待时间"],
      ["external", "等待外部结果"], ["project", "等待目录可用"], ["connection", "等待连接"],
    ] as const) {
      mo(act({ tickets: [{ ...task, status: "waiting", waiting: reason ? { reason, since: 1 } : undefined }] }), { state: "idle", label });
    }

    const ready = { ...task, status: "ready" as const, completedAt: 20, updatedAt: 30 };
    mo(act({ tickets: [ready], entries: [entry({ eventAt: 10 })] }), { state: "success", eventId: "ticket:other:completed:20" });
    eq(at.agentProfileCompletions({ tickets: [ready], entries: [entry({ eventAt: 10 })] }).map((c) => c.eventId),
      ["ticket:other:completed:20", "root:3:completed"]);
  });

  it("keeps call and recording states separate from composer attention", () => {
    const input = {} as HTMLTextAreaElement;
    vi.spyOn(composerAttention, "useComposerAttention").mockReturnValue(input);
    const probe = (voice: voiceContext.VoiceWorkspace | null, connected = true) => {
      let out!: ReturnType<typeof at.useAgentCompanion>;
      const Probe = () => {
        out = at.useAgentCompanion({ scope: "root", connected, tickets: [], entries: [], voice });
        return null;
      };
      ssr(<Probe />);
      return out;
    };
    mo(probe(null), { activity: { state: "listening" }, attentionTarget: input });
    mo(probe(null, false), { activity: { state: "offline" }, attentionTarget: null });
    mo(probe(callCtx(null, true)), { activity: { state: "listening" }, attentionTarget: null });
    for (const [state, muted, expected] of [
      ["listening", false, "listening"], ["listening", true, "idle"], ["speaking", false, "speaking"],
      ["working", false, "thinking"], ["reconnecting", false, "idle"],
    ] as const) {
      mo(probe(callCtx({ state, muted })), { activity: { state: expected }, attentionTarget: null });
    }
    mo(probe(callCtx({ state: "ended", error: "lost" })), { activity: { state: "error" }, attentionTarget: null });
  });

  it.each(["queued", "running", "pausing", "waiting", "blocked"] as const)(
    "celebrates observed %s task becoming ready once",
    (status) => {
      const tracker = new at.CompanionCompletionTracker(snap({ tickets: [ticket({ status })] }));
      const ready = snap({ tickets: [ticket({ status: "ready", completedAt: 20 })] });
      eq([tracker.observe(ready), tracker.observe(ready)], [{ eventId: "ticket:task:completed:20", reset: false }, { reset: false }]);
    },
  );

  it("baselines history, ignores settled work, handles live and scope resets", () => {
    const older = ticket({ id: "old", status: "ready", completedAt: 5 });
    const newer = ticket({ id: "new", status: "ready", completedAt: 10 });
    const base = new at.CompanionCompletionTracker(snap({ tickets: [older, newer], entries: [entry()] }));
    eq([
      base.observe(snap({ tickets: [older] })),
      base.observe(snap({ tickets: [older, { ...newer, updatedAt: 50, userSummary: "编辑" }] })),
    ], [{ reset: false }, { reset: false }]);

    const liveTr = new at.CompanionCompletionTracker(snap({ live: live({ busy: true }) }));
    eq([
      liveTr.observe(snap({ live: undefined })), liveTr.observe(snap()),
      liveTr.observe(snap({ entries: [entry()] })), liveTr.observe(snap({ entries: [entry()] })),
    ], [{ reset: false }, { reset: false }, { eventId: "root:3:completed", reset: false }, { reset: false }]);

    const failTr = new at.CompanionCompletionTracker(snap({ live: live({ busy: true }) }));
    eq([
      failTr.observe(snap({ live: live({ runFailure: { reason: "aborted" } }) })),
      failTr.observe(snap({ entries: [entry()] })),
    ], [{ reset: false }, { reset: false }]);

    const scTr = new at.CompanionCompletionTracker(snap({ live: live({ busy: true }), tickets: [ticket()] }));
    eq([
      scTr.observe(snap({ scope: "other", tickets: [ticket({ status: "ready", completedAt: 20 })], entries: [entry()] })),
      scTr.observe(snap({ scope: "other", connected: false })),
      scTr.observe(snap({ scope: "other", connected: true, tickets: [ticket({ status: "ready", completedAt: 25 })] })),
      scTr.observe(snap({ scope: "other", connected: true, tickets: [ticket()] })),
      scTr.observe(snap({ scope: "other", connected: true, tickets: [ticket({ status: "ready", completedAt: 30 })] })),
    ], [{ reset: true }, { reset: true }, { reset: true }, { reset: false }, { eventId: "ticket:task:completed:30", reset: false }]);
  });
});

describe("updateAgentTerminal, TopicDraftStore, and topic activity", () => {
  const msgs: P.ChatDisplayItem[] = [{ id: 1, role: "user", text: "检查项目" }, { id: 2, role: "assistant", text: "已检查" }];
  const baseTicket = ticket({ id: "t" });
  const texts = (s: AgentTerminalState) => s.entries.map((e) => e.text);

  it("tracks running stages, dedups retries/tools, avoids topic-change false completion", () => {
    let s = updateAgentTerminal(null, {
      topicId: "root",
      messages: [{ id: 1, role: "user", text: "检查" }, { id: 2, role: "assistant", text: "", thinking: "检查项目结构" }],
      live: live({ busy: true, streamingThinking: "检查项目结构" }),
    });
    eq(texts(s), ["开始执行", "思考中 · 检查项目结构"]);
    s = updateAgentTerminal(null, { topicId: "root", live: live({ busy: true, streamingThinking: "先检查" }) });
    const thinkId = s.entries.at(-1)!.id;
    s = updateAgentTerminal(s, { topicId: "root", live: live({ busy: true, streamingThinking: "先检查，再验证" }) });
    mo(s.entries.at(-1)!, { id: thinkId, text: "思考中 · 先检查，再验证" });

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
    eq(texts(s).filter((x) => x.startsWith("重试")), ["重试 · 第 1 次"]);
    len(texts(s).filter((x) => x === "调用工具 · read"), 1);
    expect(texts(s)).toContain("工具输出 · 第一段，新增");
    s = updateAgentTerminal(s, { topicId: "root", live: live() });
    expect(texts(s)).toContain("调用结束 · read");
    mo(s.entries.at(-1)!, { text: "执行完成", outcome: "completed" });
    eq(updateAgentTerminal(s, { topicId: "root", live: live() }).entries, s.entries);

    const switched = updateAgentTerminal(updateAgentTerminal(null, { topicId: "old", live: live({ busy: true }) }), { topicId: "new", messages: msgs });
    expect(texts(switched)).not.toContain("执行完成");
    is(switched.entries.every((e) => e.id.startsWith("new:")), true);

    for (const [reason, detail, exp] of [["aborted", undefined, "stopped"], ["model_error", "503", "failed"], ["aborted", "中断", "failed"]] as const) {
      is(updateAgentTerminal(null, { topicId: "root", messages: msgs, live: live({ runFailure: { reason, detail } }) }).entries.at(-1)?.outcome, exp);
    }

    let tState = updateAgentTerminal(null, { topicId: "root", tickets: [baseTicket] });
    const ready: P.TicketCardView = { ...baseTicket, status: "ready", completedAt: 5, updatedAt: 6 };
    tState = updateAgentTerminal(tState, { topicId: "root", tickets: [ready] });
    mo(tState.entries.at(-1)!, { tone: "done", outcome: "completed", eventId: "ticket:t:completed:5" });
    tState = updateAgentTerminal(tState, { topicId: "root", tickets: [{ ...ready, userSummary: "补充", updatedAt: 7 }] });
    is(tState.entries.at(-1)?.eventId, "ticket:t:completed:5");
    tState = updateAgentTerminal(tState, { topicId: "root", tickets: [{ ...ready, status: "closed", updatedAt: 8 }] });
    mo(tState.entries.at(-1)!, { tone: "info", outcome: "closed", eventId: "ticket:t:closed:8" });

    let bounded: AgentTerminalState | null = null;
    for (let i = 0; i < 100; i++) {
      bounded = updateAgentTerminal(bounded, { topicId: "root", live: live({ busy: true, activeTools: [{ callId: `c-${i}`, name: "read" }] }) });
      bounded = updateAgentTerminal(bounded, { topicId: "root", live: live() });
    }
    eq([bounded!.entries.length, Object.keys(bounded!.tools).length, bounded!.tools["c-0"], bounded!.tools["c-99"]?.ended], [80, 80, undefined, true]);
  });

  const setupStore = (create: (o: td.TopicDraftCreateOptions) => Promise<P.TopicSummary> = async (o) =>
    makeTopic({ id: "saved", projectId: o.projectId, title: o.title ?? "新对话" })) => {
    const onSaved = vi.fn(), createTopic = vi.fn(create);
    return { store: new td.TopicDraftStore({ create: createTopic, onSaved }), createTopic, onSaved };
  };

  it("reuses drafts, dedups in-flight saves, handles retries, prunes, tracks activity", async () => {
    const req = deferred<P.TopicSummary>(), { store, createTopic, onSaved } = setupStore(() => req.promise);
    const local = store.start("project-one", "新对话");
    store.leave();
    is(store.start("project-one", "Renamed").id, local.id);

    const sending = store.ensure(local.id, { title: "排查连接", draft: true });
    is(store.ensure(local.id), sending);
    await Promise.resolve();
    expect(createTopic).toHaveBeenCalledExactlyOnceWith({ projectId: "project-one", title: "排查连接", draft: true });
    const saved = makeTopic({ id: "real-1", projectId: "project-one", title: "排查连接" });
    req.resolve(saved);
    await expect(sending).resolves.toBe(saved);
    expect(onSaved).toHaveBeenCalledExactlyOnceWith(local.id, saved, true);
    is(store.draftTopicId(saved.id), local.id);
    expect(store.start("project-one").id).not.toBe(local.id);

    const failReq = deferred<P.TopicSummary>(), { store: s2 } = setupStore(() => failReq.promise);
    const d1 = s2.start("gone");
    eq([s2.pruneMissingProjects(new Set(["alive"])), s2.isLocal(d1.id)], [true, false]);
    const d2 = s2.start(), flight = s2.ensure(d2.id);
    thr(() => s2.discard(d2.id), "still in progress");
    failReq.reject(new Error("offline"));
    await rej(flight, "offline");
    s2.discard(d2.id);
    await rej(s2.ensure(d2.id), "no longer available");

    eq([
      td.deriveDraftTopicTitle("   \n  "), td.deriveDraftTopicTitle("@ticket:t-1  帮我排查登录\n第二行"),
      td.deriveDraftTopicTitle("12345678901234567890"), td.deriveDraftTopicTitle("", ["architecture-diagram.png"]),
      td.conversationViewKey("root", "topic:root", 5), td.conversationViewKey("topic-42", "topic:local-topic:abc", 42),
    ], [undefined, "帮我排查登录", "123456789012345678…", "architecture-diagr…", "topic:root:5", "topic:local-topic:abc"]);

    const topics: P.TopicSummary[] = [
      makeTopic({ id: "root", title: "Kulo" }),
      makeTopic({ id: "project-topic", projectId: "project", conversationId: 2, title: "项目讨论" }),
    ];
    const task = makeTicket({ id: "task", title: "任务", status: "running", originTopicId: "project-topic" });
    const act = (id: number, busy = false) => ({ busy, queuedCount: 0, lastAssistantMessageId: id });
    const rec: P.TicketCardView = {
      ...task, status: "failed", recovery: { state: "recovering", attempts: 1, startedAt: 1, deadlineAt: 100 },
    };
    eq(reconcileTopicActivity({ topics, tickets: [rec], topicActivities: {}, seen: {} }).states["project-topic"],
      { running: true, queued: false, unread: false, unreadCount: 0 });
    eq(topicNotifications([rec, { ...rec, id: "c", cleanupPending: true }], "project-topic"),
      { failureCount: 0, attentionCount: 1 });

    const runRec = (
      ta: Parameters<typeof reconcileTopicActivity>[0]["topicActivities"], seen: SeenTopicActivities, rid?: string,
    ) =>
      reconcileTopicActivity({ topics, tickets: [], topicActivities: ta, seen, readableTopicId: rid });
    const base = runRec({ root: act(8), "project-topic": act(12) }, {}).seen;
    const partial = runRec({ root: act(10, true) }, base, "root");
    mo(partial.seen.root!, { assistant: 10, settled: 8 });
    is(runRec({ root: act(10) }, partial.seen).states.root?.unread, true);

    const replied = runRec({ "project-topic": act(14) }, base, "root");
    is(replied.states["project-topic"]?.unread, true);
    const reloaded = runRec({}, parseSeenTopicActivities(JSON.stringify(replied.seen)), "root");
    eq(reloaded.states["project-topic"], { running: false, queued: false, unread: true, unreadCount: 1 });
    is(runRec({ "project-topic": act(14) }, reloaded.seen, "project-topic").states["project-topic"]?.unread, false);

    const proactive = makeTopic({ id: "p-1", origin: "proactive", proactiveSeq: 1 });
    const first = reconcileTopicActivity({
      topics: [...topics, proactive], tickets: [], topicActivities: { "p-1": act(20) }, seen: {}, readableTopicId: "root",
    });
    const opened = reconcileTopicActivity({
      topics: [...topics, proactive], tickets: [], topicActivities: { "p-1": act(20) }, seen: first.seen, readableTopicId: "p-1",
    });
    const bumped = reconcileTopicActivity({
      topics: [...topics, { ...proactive, proactiveSeq: 2 }], tickets: [],
      topicActivities: { "p-1": act(20) }, seen: opened.seen, readableTopicId: "root",
    });
    eq([first.states["p-1"]?.unread, opened.states["p-1"]?.unread, bumped.states["p-1"]?.unread], [true, false, true]);

    for (const bad of ["null", "[]", "{", '{"root":{"assistant":"bad","settled":0,"tasks":{}}}']) eq(parseSeenTopicActivities(bad), {});
    const seen: SeenTopicActivities = { removed: { assistant: 1, settled: 1, tasks: {} } };
    is(reconcileTopicActivity({ topics: [], tickets: [], topicActivities: {}, seen }).seen, seen);
    is(reconcileTopicActivity({ topics, tickets: [], topicActivities: {}, seen }).seen.removed, undefined);

    eq(topicNotifications([
      { ...task, status: "failed" }, { ...task, id: "u", status: "waiting", waiting: { reason: "user", since: 1 } },
      { ...task, id: "e", status: "waiting", waiting: { reason: "env", since: 1 } },
      { ...task, id: "b", status: "blocked" }, { ...task, id: "r", originTopicId: undefined, status: "failed" },
    ], "project-topic"), { failureCount: 1, attentionCount: 2 });
  });
});
