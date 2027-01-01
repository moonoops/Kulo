import { useEffect, useMemo, useRef, useState, type Ref } from "react";
import { Button } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { CatAvatar } from "../../components/cat-avatar";
import { isCatAppearance } from "../../components/cat-catalog";
import { CAT_SUCCESS_MS, type CatState } from "../../components/cat-motion";
import { CatPicker } from "../../components/cat-picker";
import { useCatPreferences } from "../../components/cat-preferences";
import { useComposerAttention } from "../../components/use-composer-attention";
import { describeLocalizedKuloError } from "../../kulo-error";
import { translate as tr, useI18n } from "../../kulo-i18n";
import { useCollaboration } from "../collaboration/context";
import { taskCompletedAt, taskIsRecovering, taskNeedsAttention, taskStatusLabel } from "../tasks/task-model";
import { hasSidebarVoiceCall, VoiceCallPanel } from "../voice/voice-call-panel";
import { useVoiceWorkspace, type VoiceWorkspace } from "../voice/voice-context";
import type { AgentTerminalEntry } from "./agent-terminal-state";
import { resolveSidebarNotice, SidebarStatusBadge } from "./sidebar-status";
import { focusEl, isRunningTask } from "./use-topic-activity";
import { resolveAvatarRing, WorkAvatar } from "./work-avatar";
import "./agent-terminal.css";

export type AgentProfileActivity = { state: CatState; label: string; detail?: string; tone?: "success" | "danger"; eventId?: string; eventAt?: number };
export type AgentProfileCompletion = { eventId: string; eventAt: number };
export type CompanionCompletionSnapshot = { scope: string; connected: boolean; live?: P.LiveStreamState; tickets: readonly P.TicketCardView[]; entries: readonly AgentTerminalEntry[] };
export type CompanionCompletionObservation = { eventId?: string; reset: boolean };
type Act = AgentProfileActivity;
type Comp = AgentProfileCompletion;
type Snap = CompanionCompletionSnapshot;
const NO_ENTRIES: readonly AgentTerminalEntry[] = [];
const ACTIVE = new Set<P.TicketStatus>(["queued", "running", "pausing", "waiting", "blocked"]);
const mk = (state: CatState, label: string, detail?: string, tone?: "success" | "danger"): Act =>
  ({ state, label, ...(detail ? { detail } : {}), ...(tone ? { tone } : {}) });
const failAct = (d?: string) => mk("error", tr("执行失败", "Execution failed"), d, "danger");
const stopAct = () => mk("idle", tr("已停止", "Stopped"));
const idleAct = () => mk("idle", tr("等待任务", "Waiting for a task"));
const thinkAct = () => mk("thinking", tr("正在思考", "Thinking"));
const listenAct = (muted = false) => mk(muted ? "idle" : "listening", muted ? tr("麦克风已静音", "Microphone muted") : tr("正在聆听", "Listening"));
const timer = (fn: () => void, ms: number) => {
  const id = setTimeout(fn, ms);
  return () => clearTimeout(id);
};
const tkComp = (tk: P.TicketCardView): Comp => {
  const eventAt = taskCompletedAt(tk) ?? tk.latestReport?.at ?? tk.updatedAt;
  return { eventId: `ticket:${tk.id}:completed:${eventAt}`, eventAt };
};
const isTk = (id: string) => id.startsWith("ticket:");

export function agentProfileCompletions({ tickets, entries }: Pick<Snap, "tickets" | "entries">): Comp[] {
  const list: Comp[] = [
    ...entries.filter((e) => e.outcome === "completed").map((e) => ({ eventId: e.eventId ?? `${e.id}:completed`, eventAt: e.eventAt ?? 0 })),
    ...tickets.filter((tk) => tk.status === "ready").map(tkComp),
  ];
  return [...new Map(list.map((c) => [c.eventId, c])).values()].sort((a, b) => b.eventAt - a.eventAt);
}
export function agentProfileActivity({ connected, live, tickets, entries, replyActive = !!live?.streamingText }: Omit<Snap, "scope"> & { replyActive?: boolean }): Act {
  if (!connected) return mk("offline", tr("连接中…", "Connecting…"));
  if (live?.busy) {
    if (live.retrying) return mk("idle", tr("正在重试", "Retrying"));
    if (live.activeTools.length) return mk("working", tr("正在执行", "Executing"), live.activeTools.at(-1)!.name);
    return live.streamingText && replyActive ? mk("speaking", tr("正在回复", "Replying")) : thinkAct();
  }
  const f = live?.runFailure && describeLocalizedKuloError(live.runFailure);
  if (f && !f.isUserAbort) return failAct(f.title);
  const a = tickets.find(taskNeedsAttention);
  if (a) {
    if (a.status === "failed" && !a.cleanupPending) return failAct(a.title);
    const lbl = a.cleanupPending || a.pendingWorkspaceApply ? taskStatusLabel(a) : a.status === "blocked" ? tr("需要处理", "Needs attention") : tr("等待确认", "Awaiting confirmation");
    return mk("waiting", lbl, a.title);
  }
  const w = tickets.find(isRunningTask);
  if (w) return mk("working", taskIsRecovering(w) ? tr("恢复中", "Recovering") : w.status === "pausing" ? tr("正在暂停", "Pausing") : tr("正在执行", "Executing"), w.title);
  const last = entries.at(-1);
  if (f?.isUserAbort) return stopAct();
  if (last?.outcome === "failed" || last?.tone === "error") return failAct(last.text);
  const wt = tickets.find((tk) => tk.status === "waiting");
  if (wt) return mk("idle", wt.waiting?.reason === "connection" ? tr("等待连接", "Waiting for connection") : taskStatusLabel(wt), wt.title);
  if (tickets.some((tk) => tk.status === "queued")) return mk("idle", tr("等待执行", "Waiting to run"));
  const done = agentProfileCompletions({ tickets, entries: last?.outcome === "completed" ? [last] : [] })[0];
  if (last?.outcome === "stopped" && (!done || (last.eventAt ?? 0) >= done.eventAt)) return stopAct();
  return done ? { state: "success", label: tr("已完成", "Completed"), tone: "success", ...done } : idleAct();
}
export class CompanionCompletionTracker {
  private p!: { sc: string; on: boolean; busy: boolean; pend: boolean; seen: Set<string>; tks: Map<string, P.TicketStatus>; lid?: string };
  constructor(s: Snap) { this.observe(s); }
  observe(s: Snap): CompanionCompletionObservation {
    const p = this.p;
    const reset = !p || s.scope !== p.sc || s.connected !== p.on;
    const comps = agentProfileCompletions(s);
    const last = s.entries.findLast((e) => e.outcome && !isTk(e.eventId ?? e.id));
    const lid = last && (last.eventId ?? `${last.id}:${last.outcome}`);
    const active = !reset && s.connected;
    const busy = active ? (s.live?.busy ?? p.busy) : (s.connected && !!s.live?.busy);
    const rawPend = active && !(s.live?.runFailure || (last && lid !== p.lid && last.outcome !== "completed") || busy) && ((p.busy && !busy) || p.pend);
    const rIds = active ? new Set(s.tickets.filter((tk) => tk.status === "ready" && ACTIVE.has(p.tks.get(tk.id)!)).map((tk) => tkComp(tk).eventId)) : undefined;
    const eventId = active ? comps.find((c) => !p.seen.has(c.eventId) && (rIds!.has(c.eventId) || (rawPend && !isTk(c.eventId))))?.eventId : undefined;
    const pend = rawPend && !comps.some((e) => !isTk(e.eventId) && !p.seen.has(e.eventId));
    this.p = { sc: s.scope, on: s.connected, busy, pend, lid, seen: new Set(comps.map((e) => e.eventId)), tks: new Map(s.tickets.map((tk) => [tk.id, tk.status])) };
    return eventId ? { eventId, reset } : { reset };
  }
}
export function useAgentCompanion(p: Snap & { voice: VoiceWorkspace | null }) {
  const { scope, connected: on, live, tickets, entries, voice } = p;
  const attn = useComposerAttention();
  const [reply, setReply] = useState(!!(live?.busy && live.streamingText));
  const [doneId, setDoneId] = useState<string>();
  const [trk] = useState(() => new CompanionCompletionTracker(p));
  useEffect(() => {
    const active = !!(live?.busy && live.streamingText);
    setReply(active);
    return active ? timer(() => setReply(false), 1400) : undefined;
  }, [scope, live?.busy, live?.responseId, live?.streamingText]);
  const call = voice?.call.call;
  const calling = !!(call && call.state !== "ended");
  const base = agentProfileActivity({ ...p, replyActive: reply });
  useEffect(() => {
    const res = trk.observe(p);
    if (res.reset || live?.busy || voice?.recordingActive || calling) setDoneId(undefined);
    else if (res.eventId && base.state === "success") setDoneId(res.eventId);
  }, [scope, on, live, tickets, entries, reply, voice?.recordingActive, call]);
  useEffect(() => (doneId ? timer(() => setDoneId(undefined), CAT_SUCCESS_MS) : undefined), [doneId]);
  let act = base.state === "success" && !doneId ? idleAct() : base;
  if (on) {
    if (calling && call) {
      act = call.live?.standby ? mk("idle", tr("待机中", "On standby"))
        : call.state === "speaking" ? mk("speaking", tr("正在说话", "Speaking"))
        : call.state === "listening" ? listenAct(call.muted)
        : call.state === "working" ? thinkAct()
        : call.state === "reconnecting" ? mk("idle", tr("正在重连", "Reconnecting"))
        : call.video?.pending === "camera" ? mk("idle", tr("正在连接视频通话", "Connecting video call"))
        : mk("idle", tr("正在连接", "Connecting"));
    } else if (call?.error) act = mk("error", tr("通话中断", "Call interrupted"), undefined, "danger");
    else if (voice?.recordingActive) act = listenAct();
    else if (voice?.speech?.phase === "playing") act = mk("speaking", tr("正在朗读", "Reading aloud"));
    else if (attn && act.state === "idle") return { activity: listenAct(), attentionTarget: attn };
  }
  return { activity: act, attentionTarget: null };
}
export function AgentProfileCard(p: {
  assistantNotice?: "attention" | "unread";
  unreadCount?: number;
  attentionCount?: number;
  failureCount?: number;
  working?: boolean;
  agentName: string; connected: boolean; activity: Act; selected?: boolean;
  callView?: "audio" | "video";
  settings?: P.KuloSettingsView | null; onSettingsUpdated?: (next: P.KuloSettingsView) => void;
  onOpenChat: () => void; buttonRef?: Ref<HTMLButtonElement>; attentionTarget?: HTMLElement | null;
}) {
  const { agentName: name, connected: on } = p;
  const { t } = useI18n();
  const { appearance, animated } = useCatPreferences();
  const { agents, editAgent } = useCollaboration();
  const main = agents.find((a) => a.id === "kulo");
  const avatar = main?.avatar;
  const [key, setKey] = useState(0);
  const open = () => {
    setKey((v) => v + 1);
    p.onOpenChat();
  };
  const working = on && !!p.working;
  const failed = (p.failureCount ?? 0) > 0;
  const attention = p.assistantNotice === "attention" || (p.attentionCount ?? 0) > 0;
  const unread = p.assistantNotice === "unread" || (p.unreadCount ?? 0) > 0;
  const unreadCount = p.unreadCount ?? (p.assistantNotice === "unread" ? 1 : 0);
  const ring = resolveAvatarRing({ working, attention, failed, disconnected: !on });
  const badge = resolveSidebarNotice({ failed, attention, unread, unreadCount });
  const chatLabel = failed ? t(`${name} 主会话，有任务失败`, `${name} main chat, failed task`)
    : attention ? t(`${name} 主会话，有待处理事项`, `${name} main chat, needs attention`)
    : unread ? t(`${name} 主会话，有新消息`, `${name} main chat, unread`) : t(`${name} 主会话`, `${name} main chat`);
  const portrait = <WorkAvatar ring={ring} disconnected={!on}>
    <CatAvatar state={p.activity.state} appearance={isCatAppearance(avatar) ? avatar : appearance} animated={animated && !ring}
      className="kulo-agent-profile-avatar" attentionTarget={p.attentionTarget} reactionKey={key} />
  </WorkAvatar>;
  return (
    <div className="kulo-agent-profile-header" data-call-view={p.callView} data-has-status={badge ? "true" : undefined}>
      {main ? <Button isIconOnly variant="ghost" className="kulo-cat-picker-trigger" onPress={() => editAgent(main.id)}
        aria-label={t(`${name} 设置`, `${name} settings`)}>{portrait}</Button>
        : <CatPicker connected={on} settings={p.settings} onSettingsUpdated={p.onSettingsUpdated}>{portrait}</CatPicker>}
      <Button ref={p.buttonRef} variant="ghost" className="kulo-agent-profile-overview"
        aria-label={working ? t(`${chatLabel}，正在工作`, `${chatLabel}, working`) : chatLabel} aria-current={p.selected ? "page" : undefined} onPress={open}>
        <span className="flex w-full min-w-0 flex-1 flex-col items-start gap-1">
          <span className="kulo-agent-profile-row relative flex w-full min-w-0 items-center justify-between gap-2">
            <strong className="min-w-0 truncate text-lg font-semibold" title={name}>{name}</strong>
            {badge && (
              <span className="kulo-agent-profile-notice" data-notice={badge.kind} aria-hidden="true">
                <SidebarStatusBadge notice={badge} />
              </span>
            )}
            <span className="kulo-agent-profile-presence inline-flex flex-none items-center justify-end gap-1 text-xs font-normal" role="status" aria-label={t("连接状态", "Connection status")} aria-atomic="true">
              <i data-connected={on} aria-hidden="true" className={`size-1.5 flex-none rounded-full ${on ? "bg-success" : "bg-muted"}`} />{on ? t("在线", "Online") : t("重连中", "Reconnecting")}
            </span>
          </span>
          {p.callView && on && <span className="max-w-full truncate text-xs text-muted" role="status" aria-atomic="true">{p.activity.label}</span>}
        </span>
      </Button>
    </div>
  );
}
export function AgentTerminal(p: Omit<Snap, "scope" | "tickets"> & {
  working?: boolean;
  unreadCount?: number; attentionCount?: number; failureCount?: number;
  agentName: string; tickets?: readonly P.TicketCardView[]; activityScope?: string; mainChatSelected?: boolean; assistantNotice?: "attention" | "unread";
  settings?: P.KuloSettingsView | null; onSettingsUpdated?: (next: P.KuloSettingsView) => void;
  onAgentClick: () => void; onOpenCallTopic: (topicId: string) => void; onCallClosed?: () => void;
}) {
  const { agentName: name, connected: on, entries, live, tickets = [] } = p;
  const { t } = useI18n();
  const voice = useVoiceWorkspace();
  const call = voice?.call.call ?? null;
  const sc = hasSidebarVoiceCall(call) ? call : null;
  const chatRef = useRef<HTMLButtonElement>(null);
  const prev = useRef(!!sc);
  useEffect(() => {
    if (prev.current && !sc && !call) focusEl(chatRef.current);
    prev.current = !!sc;
  }, [!!sc, !!call]);
  // The stream follows the selected chat, while the portrait always represents Kulo's private chat.
  const root = !p.activityScope || p.activityScope === "root";
  const rootTickets = useMemo(() => tickets.filter(tk => (tk.chatWork?.topicId ?? tk.originTopicId) === "root"), [tickets]);
  const comp = useAgentCompanion({ scope: p.activityScope ?? "root", connected: on,
    entries: root ? entries : NO_ENTRIES, live: root ? live : undefined, tickets: rootTickets, voice });
  const callView = !sc || sc.state === "ended" ? undefined : sc.video?.source || sc.video?.pending ? "video" : "audio";
  const off = !on || !!(voice?.loading || voice?.recordingActive);
  return (
    <section className="kulo-agent-profile" data-calling={!!sc} aria-label={t(`${name} 主会话与通话`, `${name} main chat and call`)}>
      <AgentProfileCard {...comp} working={p.working} assistantNotice={p.assistantNotice} unreadCount={p.unreadCount}
        attentionCount={p.attentionCount} failureCount={p.failureCount} callView={callView} buttonRef={chatRef} agentName={name} connected={on}
        settings={p.settings} onSettingsUpdated={p.onSettingsUpdated}
        selected={p.mainChatSelected} onOpenChat={p.onAgentClick} />
      {sc && voice && (
        <VoiceCallPanel call={sc} agentName={name} hideConnectionStatus={Boolean(callView && on)} onToggleMute={voice.call.toggleMute} onToggleVideo={voice.call.toggleVideo} retryDisabled={off}
          onHangup={() => {
            voice.call.hangup();
            p.onCallClosed?.();
          }}
          onRetry={() => { if (!off) void voice.call.retry(); }} onOpenChat={() => p.onOpenCallTopic(sc.target.topicId)} />
      )}
    </section>
  );
}
