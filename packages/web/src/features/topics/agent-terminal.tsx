import { useEffect, useRef, useState, type Ref } from "react";
import { Button } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { CatAvatar } from "../../components/cat-avatar";
import { CAT_SUCCESS_MS, type CatState } from "../../components/cat-motion";
import { CatPicker } from "../../components/cat-picker";
import { useCatPreferences } from "../../components/cat-preferences";
import { useComposerAttention } from "../../components/use-composer-attention";
import { describeLocalizedKuloError } from "../../kulo-error";
import { translate, useI18n } from "../../kulo-i18n";
import { taskCompletedAt, taskIsRecovering, taskNeedsAttention, taskStatusLabel } from "../tasks/task-model";
import { hasSidebarVoiceCall, VoiceCallPanel } from "../voice/voice-call-panel";
import { useVoiceWorkspace, type VoiceWorkspace } from "../voice/voice-context";
import type { AgentTerminalEntry } from "./agent-terminal-state";
import "./agent-terminal.css";

export type AgentProfileActivity = { state: CatState; label: string; detail?: string; tone?: "success" | "danger"; eventId?: string; eventAt?: number };
export type AgentProfileCompletion = { eventId: string; eventAt: number };
export type CompanionCompletionSnapshot = { scope: string; connected: boolean; live?: P.LiveStreamState; tickets: readonly P.TicketCardView[]; entries: readonly AgentTerminalEntry[] };
export type CompanionCompletionObservation = { eventId?: string; reset: boolean };

const ACTIVE_STATUSES = new Set<P.TicketStatus>(["queued", "running", "pausing", "waiting", "blocked"]);

export function agentProfileCompletions({ tickets, entries }: { tickets: readonly P.TicketCardView[]; entries: readonly AgentTerminalEntry[] }): AgentProfileCompletion[] {
  const map = new Map<string, AgentProfileCompletion>();
  for (const e of entries) {
    if (e.outcome !== "completed") continue;
    const eventId = e.eventId ?? `${e.id}:completed`;
    map.set(eventId, { eventId, eventAt: e.eventAt ?? 0 });
  }
  for (const tk of tickets) {
    if (tk.status !== "ready") continue;
    const eventAt = taskCompletedAt(tk) ?? tk.latestReport?.at ?? tk.updatedAt;
    const eventId = `ticket:${tk.id}:completed:${eventAt}`;
    map.set(eventId, { eventId, eventAt });
  }
  return [...map.values()].sort((a, b) => b.eventAt - a.eventAt);
}

export function agentProfileActivity({ connected, live, tickets, entries, replyActive = Boolean(live?.streamingText) }: {
  connected: boolean; live?: P.LiveStreamState; tickets: readonly P.TicketCardView[]; entries: readonly AgentTerminalEntry[]; replyActive?: boolean;
}): AgentProfileActivity {
  if (!connected) return { state: "offline", label: translate("连接中…", "Connecting…") };
  if (live?.busy) {
    if (live.retrying) return { state: "idle", label: translate("正在重试", "Retrying") };
    if (live.activeTools.length) return { state: "working", label: translate("正在执行", "Executing"), detail: live.activeTools.at(-1)!.name };
    return live.streamingText && replyActive ? { state: "speaking", label: translate("正在回复", "Replying") } : { state: "thinking", label: translate("正在思考", "Thinking") };
  }
  const failure = live?.runFailure && describeLocalizedKuloError(live.runFailure);
  if (failure && !failure.isUserAbort) return { state: "error", label: translate("执行失败", "Execution failed"), detail: failure.title, tone: "danger" };
  const att = tickets.find(taskNeedsAttention);
  if (att) {
    if (att.status === "failed" && !att.cleanupPending) return { state: "error", label: translate("执行失败", "Execution failed"), detail: att.title, tone: "danger" };
    const label = att.cleanupPending || att.pendingWorkspaceApply ? taskStatusLabel(att) : att.status === "blocked" ? translate("需要处理", "Needs attention") : translate("等待确认", "Awaiting confirmation");
    return { state: "waiting", label, detail: att.title };
  }
  const work = tickets.find((tk) => tk.status === "running" || tk.status === "pausing" || taskIsRecovering(tk));
  if (work) {
    const label = taskIsRecovering(work) ? translate("恢复中", "Recovering") : work.status === "pausing" ? translate("正在暂停", "Pausing") : translate("正在执行", "Executing");
    return { state: "working", label, detail: work.title };
  }
  const last = entries.at(-1);
  if (failure?.isUserAbort) return { state: "idle", label: translate("已停止", "Stopped") };
  if (last?.outcome === "failed" || last?.tone === "error") return { state: "error", label: translate("执行失败", "Execution failed"), detail: last.text, tone: "danger" };
  const wait = tickets.find((tk) => tk.status === "waiting");
  if (wait) return { state: "idle", label: wait.waiting?.reason === "connection" ? translate("等待连接", "Waiting for connection") : taskStatusLabel(wait), detail: wait.title };
  if (tickets.some((tk) => tk.status === "queued")) return { state: "idle", label: translate("等待执行", "Waiting to run") };
  const done = agentProfileCompletions({ tickets, entries: last?.outcome === "completed" ? [last] : [] })[0];
  if (last?.outcome === "stopped" && (!done || (last.eventAt ?? 0) >= done.eventAt)) return { state: "idle", label: translate("已停止", "Stopped") };
  return done ? { state: "success", label: translate("已完成", "Completed"), tone: "success", ...done } : { state: "idle", label: translate("等待任务", "Waiting for a task") };
}

const liveSettlement = (entries: readonly AgentTerminalEntry[]) => entries.findLast((e) => e.outcome && !(e.eventId ?? e.id).startsWith("ticket:"));
const settlementId = (entry: AgentTerminalEntry | undefined) => entry && (entry.eventId ?? `${entry.id}:${entry.outcome}`);

export class CompanionCompletionTracker {
  private scope: string;
  private connected: boolean;
  private busy: boolean;
  private pendingLive = false;
  private seen: Set<string>;
  private tickets: Map<string, P.TicketStatus>;
  private liveId?: string;

  constructor(s: CompanionCompletionSnapshot) {
    this.scope = s.scope;
    this.connected = s.connected;
    this.busy = s.connected && Boolean(s.live?.busy);
    this.seen = new Set(agentProfileCompletions(s).map((e) => e.eventId));
    this.tickets = new Map(s.tickets.map((tk) => [tk.id, tk.status]));
    this.liveId = settlementId(liveSettlement(s.entries));
  }

  observe(s: CompanionCompletionSnapshot): CompanionCompletionObservation {
    const reset = s.scope !== this.scope || s.connected !== this.connected;
    const completions = agentProfileCompletions(s);
    const seen = new Set(completions.map((e) => e.eventId));
    const tickets = new Map(s.tickets.map((tk) => [tk.id, tk.status]));
    const latest = liveSettlement(s.entries);
    const latestId = settlementId(latest);
    let eventId: string | undefined;

    if (reset || !s.connected) {
      this.busy = s.connected && Boolean(s.live?.busy);
      this.pendingLive = false;
    } else {
      const busy = s.live?.busy ?? this.busy;
      const newFail = latest && latestId !== this.liveId && latest.outcome !== "completed";
      if (s.live?.runFailure || newFail || busy) this.pendingLive = false;
      else if (this.busy && !busy) this.pendingLive = true;
      const newlyReady = s.tickets.filter((tk) => tk.status === "ready" && this.tickets.has(tk.id) && ACTIVE_STATUSES.has(this.tickets.get(tk.id)!));
      const eligible = new Set(agentProfileCompletions({ tickets: newlyReady, entries: [] }).map((e) => e.eventId));
      if (this.pendingLive) {
        const liveDone = completions.filter((e) => !e.eventId.startsWith("ticket:") && !this.seen.has(e.eventId));
        for (const c of liveDone) eligible.add(c.eventId);
        if (liveDone.length) this.pendingLive = false;
      }
      eventId = completions.find((c) => eligible.has(c.eventId) && !this.seen.has(c.eventId))?.eventId;
      this.busy = busy;
    }
    this.scope = s.scope;
    this.connected = s.connected;
    this.seen = seen;
    this.tickets = tickets;
    this.liveId = latestId;
    return eventId ? { eventId, reset } : { reset };
  }
}

export function useAgentCompanion({ scope, connected, live, tickets, entries, voice }: {
  scope: string; connected: boolean; live?: P.LiveStreamState; tickets: readonly P.TicketCardView[]; entries: readonly AgentTerminalEntry[]; voice: VoiceWorkspace | null;
}): { activity: AgentProfileActivity; attentionTarget: HTMLTextAreaElement | null } {
  const attentionTarget = useComposerAttention();
  const [replyActive, setReplyActive] = useState(Boolean(live?.busy && live.streamingText));
  const [completion, setCompletion] = useState<string>();
  const tracker = useRef<CompanionCompletionTracker | null>(null);
  if (!tracker.current) tracker.current = new CompanionCompletionTracker({ scope, connected, live, tickets, entries });

  useEffect(() => {
    if (!live?.busy || !live.streamingText) {
      setReplyActive(false);
      return;
    }
    setReplyActive(true);
    const timer = setTimeout(() => setReplyActive(false), 1400);
    return () => clearTimeout(timer);
  }, [scope, live?.busy, live?.responseId, live?.streamingText]);

  useEffect(() => {
    const result = tracker.current!.observe({ scope, connected, live, tickets, entries });
    const occupied = live?.busy || voice?.recordingActive || (voice?.call.call && voice.call.call.state !== "ended");
    if (result.reset || occupied) setCompletion(undefined);
    else if (result.eventId && agentProfileActivity({ connected, live, tickets, entries, replyActive }).state === "success") setCompletion(result.eventId);
  }, [scope, connected, live, tickets, entries, replyActive, voice?.recordingActive, voice?.call.call]);

  useEffect(() => {
    if (!completion) return;
    const timer = setTimeout(() => setCompletion(undefined), CAT_SUCCESS_MS);
    return () => clearTimeout(timer);
  }, [completion]);

  let activity = agentProfileActivity({ connected, live, tickets, entries, replyActive });
  let composerAttention: HTMLTextAreaElement | null = null;
  if (activity.state === "success" && !completion) activity = { state: "idle", label: translate("等待任务", "Waiting for a task") };
  if (connected) {
    const call = voice?.call.call;
    if (call && call.state !== "ended") {
      activity = call.state === "speaking" ? { state: "speaking", label: translate("正在说话", "Speaking") }
        : call.state === "listening" ? { state: call.muted ? "idle" : "listening", label: translate("正在聆听", "Listening") }
        : call.state === "working" ? { state: "thinking", label: translate("正在思考", "Thinking") }
        : { state: "idle", label: translate("连接中…", "Connecting…") };
    } else if (call?.error) activity = { state: "error", label: translate("通话中断", "Call interrupted"), tone: "danger" };
    else if (voice?.recordingActive) activity = { state: "listening", label: translate("正在聆听", "Listening") };
    else if (voice?.speech?.phase === "playing") activity = { state: "speaking", label: translate("正在朗读", "Reading aloud") };
    else if (attentionTarget && activity.state === "idle") {
      activity = { state: "listening", label: translate("正在聆听", "Listening") };
      composerAttention = attentionTarget;
    }
  }
  return { activity, attentionTarget: composerAttention };
}

export function AgentProfileCard(p: {
  agentName: string; connected: boolean; activity: AgentProfileActivity; selected?: boolean;
  onOpenChat: () => void; buttonRef?: Ref<HTMLButtonElement>; attentionTarget?: HTMLElement | null;
}) {
  const { t } = useI18n();
  const { appearance, animated } = useCatPreferences();
  const [reactionKey, setReactionKey] = useState(0);
  const openChat = () => {
    setReactionKey((v) => v + 1);
    p.onOpenChat();
  };
  return (
    <div className="kulo-agent-profile-header">
      <CatPicker><CatAvatar state={p.activity.state} appearance={appearance} animated={animated} className="kulo-agent-profile-avatar" attentionTarget={p.attentionTarget} reactionKey={reactionKey} /></CatPicker>
      <Button ref={p.buttonRef} variant="ghost" className="kulo-agent-profile-overview" aria-label={t(`${p.agentName} 主会话`, `${p.agentName} main chat`)} aria-current={p.selected ? "page" : undefined} onPress={openChat}>
        <span className="kulo-agent-profile-identity">
          <span className="kulo-agent-profile-title-row">
            <strong className="kulo-agent-profile-name" title={p.agentName}>{p.agentName}</strong>
            <span className="kulo-agent-profile-presence" role="status" aria-label={t("连接状态", "Connection status")} aria-atomic="true">
              <i data-connected={p.connected} aria-hidden="true" />
              {p.connected ? t("在线", "Online") : t("重连中", "Reconnecting")}
            </span>
          </span>
          <span className="kulo-agent-profile-chat-label">{t("主会话", "Main chat")}</span>
        </span>
      </Button>
    </div>
  );
}

export function AgentTerminal(p: {
  agentName: string; connected: boolean; entries: readonly AgentTerminalEntry[]; live?: P.LiveStreamState;
  tickets?: readonly P.TicketCardView[]; activityScope?: string; mainChatSelected?: boolean;
  onAgentClick: () => void; onOpenCallTopic: (topicId: string) => void; onCallClosed?: () => void;
}) {
  const { t } = useI18n();
  const voice = useVoiceWorkspace();
  const call = voice?.call.call ?? null;
  const sidebarCall = hasSidebarVoiceCall(call) ? call : null;
  const mainChatRef = useRef<HTMLButtonElement>(null);
  const prevCall = useRef(Boolean(sidebarCall));
  useEffect(() => {
    if (prevCall.current && !sidebarCall && !call) mainChatRef.current?.focus({ preventScroll: true });
    prevCall.current = Boolean(sidebarCall);
  }, [Boolean(sidebarCall), Boolean(call)]);
  const { activity, attentionTarget } = useAgentCompanion({ scope: p.activityScope ?? "root", connected: p.connected, entries: p.entries, live: p.live, tickets: p.tickets ?? [], voice });
  const callDisabled = !p.connected || Boolean(voice?.loading) || Boolean(voice?.recordingActive);
  const hangup = () => {
    voice?.call.hangup();
    p.onCallClosed?.();
  };

  return (
    <section className="kulo-agent-profile" data-calling={Boolean(sidebarCall)} aria-label={t(`${p.agentName} 主会话与通话`, `${p.agentName} main chat and call`)}>
      <AgentProfileCard buttonRef={mainChatRef} agentName={p.agentName} connected={p.connected} activity={activity} attentionTarget={attentionTarget} selected={p.mainChatSelected ?? false} onOpenChat={p.onAgentClick} />
      {sidebarCall && voice && (
        <VoiceCallPanel
          call={sidebarCall} agentName={p.agentName} onHangup={hangup} onToggleMute={voice.call.toggleMute}
          retryDisabled={callDisabled} onRetry={() => { if (!callDisabled) void voice.call.start(sidebarCall.target); }}
          onOpenChat={() => p.onOpenCallTopic(sidebarCall.target.topicId)}
        />
      )}
    </section>
  );
}
