import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import type { LiveStreamState, TicketCardView } from "@kulo/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as composerAttention from "../../components/use-composer-attention";
import * as voiceContext from "../voice/voice-context";
import { makeTicket } from "../../../test/helpers/fixtures";
import type { AgentTerminalEntry } from "./agent-terminal-state";
import {
  AgentProfileCard,
  AgentTerminal,
  agentProfileActivity,
  agentProfileCompletions,
  CompanionCompletionTracker,
  useAgentCompanion,
  type CompanionCompletionSnapshot,
} from "./agent-terminal";

const css = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "agent-terminal.css"), "utf8");
const live = (patch: Partial<LiveStreamState> = {}): LiveStreamState => ({ busy: false, activeTools: [], queuedCount: 0, ...patch });
const ticket = (patch: Partial<TicketCardView> = {}) => makeTicket({ id: "task", title: "检查项目", status: "running", originTopicId: "root", ...patch });
const entry = (patch: Partial<AgentTerminalEntry> = {}): AgentTerminalEntry => ({
  id: "root:3", text: "执行完成", tone: "done", outcome: "completed", eventId: "root:3:completed", eventAt: 10, ...patch,
});
const snap = (patch: Partial<CompanionCompletionSnapshot> = {}): CompanionCompletionSnapshot => ({
  scope: "root", connected: true, live: live(), tickets: [], entries: [], ...patch,
});

afterEach(() => vi.restoreAllMocks());

describe("AgentProfileCard, AgentTerminal, and layout CSS", () => {
  it("renders identity card, offline main chat, call states, and layered grid CSS", () => {
    const card = renderToStaticMarkup(
      <AgentProfileCard agentName="Kulo" connected activity={{ state: "idle", label: "等待任务" }} selected onOpenChat={vi.fn()} />,
    );
    const buttons = card.match(/<button\b[\s\S]*?<\/button>/g) ?? [];
    expect(buttons).toHaveLength(2);
    expect(buttons[0]).toContain('aria-label="更换 Kulo 形象"');
    expect(buttons[1]).toContain('aria-label="Kulo 主会话"');
    expect(buttons[1]).toContain('aria-current="page"');
    expect(card).toContain("在线");

    vi.spyOn(voiceContext, "useVoiceWorkspace").mockReturnValue(null);
    const offline = renderToStaticMarkup(<AgentTerminal agentName="Kulo" connected={false} entries={[]} onAgentClick={vi.fn()} onOpenCallTopic={vi.fn()} />);
    expect(offline).toContain("重连中");
    expect(offline).not.toContain('disabled=""');

    for (const recordingActive of [true, false]) {
      const ctx = {
        recordingActive, loading: false, snapshot: null,
        call: { call: { target: { topicId: "root", title: "与 Kulo 对话" }, state: "ended", muted: false, minimized: false, captionsEnabled: false, captions: [] }, start: vi.fn(), hangup: vi.fn(), minimize: vi.fn(), expand: vi.fn(), toggleMute: vi.fn(), toggleCaptions: vi.fn() },
      } as unknown as voiceContext.VoiceWorkspace;
      vi.spyOn(voiceContext, "useVoiceWorkspace").mockReturnValue(ctx);
      const html = renderToStaticMarkup(<AgentTerminal agentName="Kulo" connected entries={[]} onAgentClick={vi.fn()} onOpenCallTopic={vi.fn()} />);
      expect(html.match(/<button\b[^>]*aria-label="重新通话"[^>]*>/)?.[0]?.includes('disabled=""')).toBe(recordingActive);
    }

    vi.spyOn(voiceContext, "useVoiceWorkspace").mockReturnValue({
      recordingActive: false, loading: false, snapshot: null,
      call: { call: { target: { topicId: "root", title: "与 Kulo 对话" }, state: "ended", muted: false, minimized: false, captionsEnabled: false, captions: [], error: "连接已断开" } },
    } as unknown as voiceContext.VoiceWorkspace);
    const errHtml = renderToStaticMarkup(<AgentTerminal agentName="Kulo" connected entries={[]} onAgentClick={vi.fn()} onOpenCallTopic={vi.fn()} />);
    expect(errHtml).toContain('data-calling="false"');
    expect(errHtml).toContain('data-state="error"');
    expect(errHtml).not.toContain("连接已断开");

    vi.spyOn(voiceContext, "useVoiceWorkspace").mockReturnValue({
      call: { call: { target: { topicId: "design", title: "界面设计" }, state: "speaking", startedAt: Date.now(), muted: false, minimized: false, captionsEnabled: true, captions: [] } },
    } as unknown as voiceContext.VoiceWorkspace);
    const activeCall = renderToStaticMarkup(<AgentTerminal agentName="Kulo" connected entries={[]} mainChatSelected onAgentClick={vi.fn()} onOpenCallTopic={vi.fn()} />);
    expect(activeCall).toContain("界面设计");
    expect(activeCall).toContain('data-state="speaking"');

    expect(css).toMatch(/\.kulo-agent-profile-header\s*\{[^}]*\bdisplay:\s*grid\b/);
    expect(css).toMatch(/\.kulo-agent-profile-header\s*>\s*\.kulo-cat-picker-trigger\s*\{[^}]*\bz-index:\s*1\b/);
    expect(css).toContain("padding-inline-start: calc(var(--kulo-space-3) * 2 + 64px)");
    expect(css).toContain('.kulo-agent-profile-header:has(> .kulo-agent-profile-overview[data-hovered="true"])');
    expect(css).not.toMatch(/\.kulo-agent-profile-header:has\([^)]*kulo-cat-picker-trigger/);
  });
});

describe("agentProfileActivity and useAgentCompanion", () => {
  it("prioritizes connectivity, foreground work, actionable attention, passive waits, and completions", () => {
    const task = ticket({ id: "other", title: "核对文档", originTopicId: "another-topic" });
    expect(agentProfileActivity({ connected: false, live: live({ busy: true }), tickets: [task], entries: [] })).toMatchObject({ state: "offline" });
    expect(agentProfileActivity({ connected: true, live: live({ busy: true, activeTools: [{ callId: "r", name: "read" }] }), tickets: [], entries: [] })).toMatchObject({ state: "working", detail: "read" });
    expect(agentProfileActivity({ connected: true, live: live({ busy: true, streamingText: "回复中" }), tickets: [], entries: [] })).toMatchObject({ state: "speaking" });
    expect(agentProfileActivity({ connected: true, live: live({ busy: true, streamingText: "文字" }), replyActive: false, tickets: [], entries: [] })).toMatchObject({ state: "thinking" });
    expect(agentProfileActivity({ connected: true, live: live({ busy: true, retrying: { attempt: 1, at: 1 } }), tickets: [], entries: [] })).toMatchObject({ state: "idle", label: "正在重试" });
    expect(agentProfileActivity({ connected: true, tickets: [{ ...task, status: "failed", recovery: { state: "recovering", attempts: 1, startedAt: 1, deadlineAt: 100 } }], entries: [] })).toMatchObject({ state: "working", label: "恢复中" });
    expect(agentProfileActivity({ connected: true, tickets: [task, { ...task, id: "w", status: "waiting", waiting: { reason: "user", since: 1 } }], entries: [] })).toMatchObject({ state: "waiting", label: "等待确认" });
    expect(agentProfileActivity({ connected: true, tickets: [{ ...task, status: "blocked" }], entries: [] })).toMatchObject({ state: "waiting", label: "需要处理" });
    expect(agentProfileActivity({ connected: true, tickets: [{ ...task, status: "ready", cleanupPending: true }], entries: [] })).toMatchObject({ state: "waiting", label: "清理待确认" });
    expect(agentProfileActivity({ connected: true, tickets: [], live: live({ runFailure: { reason: "aborted" } }), entries: [entry()] })).toMatchObject({ state: "idle", label: "已停止" });
    expect(agentProfileActivity({ connected: true, tickets: [], live: live({ runFailure: { reason: "aborted", detail: "中断" } }), entries: [] })).toMatchObject({ state: "error", tone: "danger" });

    for (const [reason, label] of [[undefined, "等待中"], ["env", "等待设备"], ["time", "等待时间"], ["external", "等待外部结果"], ["project", "等待项目"], ["connection", "等待连接"]] as const) {
      expect(agentProfileActivity({ connected: true, tickets: [{ ...task, status: "waiting", waiting: reason ? { reason, since: 1 } : undefined }], entries: [] })).toMatchObject({ state: "idle", label });
    }
    for (const bad of [{ id: "c", tone: "done" as const, outcome: "closed" as const, text: "x" }, { id: "l", tone: "done" as const, text: "x" }]) {
      expect(agentProfileActivity({ connected: true, tickets: [], entries: [bad] })).toMatchObject({ state: "idle" });
    }

    const ready = { ...task, status: "ready" as const, completedAt: 20, updatedAt: 30 };
    expect(agentProfileActivity({ connected: true, tickets: [ready], entries: [entry({ eventAt: 10 })] })).toMatchObject({ state: "success", eventId: "ticket:other:completed:20" });
    expect(agentProfileCompletions({ tickets: [ready], entries: [entry({ eventAt: 10 })] }).map((c) => c.eventId)).toEqual(["ticket:other:completed:20", "root:3:completed"]);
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
      renderToStaticMarkup(<Probe />);
      return out;
    };
    expect(probe(null)).toMatchObject({ activity: { state: "listening" }, attentionTarget: input });
    expect(probe(null, false)).toMatchObject({ activity: { state: "offline" }, attentionTarget: null });
    expect(probe({ call: { call: null }, recordingActive: true } as unknown as voiceContext.VoiceWorkspace)).toMatchObject({ activity: { state: "listening" }, attentionTarget: null });
    for (const [state, muted, expected] of [["listening", false, "listening"], ["listening", true, "idle"], ["speaking", false, "speaking"], ["working", false, "thinking"], ["reconnecting", false, "idle"]] as const) {
      expect(probe({ call: { call: { state, muted } }, recordingActive: false } as unknown as voiceContext.VoiceWorkspace)).toMatchObject({ activity: { state: expected }, attentionTarget: null });
    }
    expect(probe({ call: { call: { state: "ended", error: "lost" } } } as unknown as voiceContext.VoiceWorkspace)).toMatchObject({ activity: { state: "error" }, attentionTarget: null });
  });
});

describe("CompanionCompletionTracker", () => {
  it.each(["queued", "running", "pausing", "waiting", "blocked"] as const)("celebrates observed %s task becoming ready once", (status) => {
    const tracker = new CompanionCompletionTracker(snap({ tickets: [ticket({ status })] }));
    const ready = snap({ tickets: [ticket({ status: "ready", completedAt: 20 })] });
    expect(tracker.observe(ready)).toEqual({ eventId: "ticket:task:completed:20", reset: false });
    expect(tracker.observe(ready)).toEqual({ reset: false });
  });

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
    expect(scopeTracker.observe(snap({ scope: "other", tickets: [ticket({ status: "ready", completedAt: 20 })], entries: [entry()] }))).toEqual({ reset: true });
    expect(scopeTracker.observe(snap({ scope: "other", connected: false }))).toEqual({ reset: true });
    expect(scopeTracker.observe(snap({ scope: "other", connected: true, tickets: [ticket({ status: "ready", completedAt: 25 })] }))).toEqual({ reset: true });
    expect(scopeTracker.observe(snap({ scope: "other", connected: true, tickets: [ticket()] }))).toEqual({ reset: false });
    expect(scopeTracker.observe(snap({ scope: "other", connected: true, tickets: [ticket({ status: "ready", completedAt: 30 })] }))).toEqual({ eventId: "ticket:task:completed:30", reset: false });
  });
});
