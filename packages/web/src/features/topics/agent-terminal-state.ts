import type * as P from "@kulo/protocol";
import { describeLocalizedKuloError } from "../../kulo-error";
import { translate as t } from "../../kulo-i18n";
import { taskStatusLabel, taskSummary } from "../tasks/task-model";

export interface AgentTerminalEntry {
  id: string; text: string; tone: "info" | "thinking" | "tool" | "output" | "done" | "error";
  outcome?: "completed" | "failed" | "stopped" | "closed"; eventId?: string; eventAt?: number;
}
type Settlement = { outcome: NonNullable<AgentTerminalEntry["outcome"]>; eventId?: string; eventAt?: number };

export interface AgentTerminalState {
  topicId: string; entries: readonly AgentTerminalEntry[]; sequence: number;
  messagesSeen: readonly number[]; messagesLoaded: boolean; liveLoaded: boolean; busy: boolean;
  stage?: string; stageEntryId?: string;
  tools: Record<string, { name: string; ended: boolean; order: number; output?: string; outputEntryId?: string }>;
  activeToolIds: readonly string[]; latestReplyId?: number; settledReplyId?: number;
  failure?: string; thinking?: string; replying?: boolean; retry?: string; ticketsSeen?: Record<string, string>;
}

const ACTIVE_TICKET_STATUS = new Set<P.TicketStatus>(["queued", "running", "pausing", "waiting", "blocked"]);
const TICKET_OUTCOME: Partial<Record<P.TicketStatus, NonNullable<AgentTerminalEntry["outcome"]>>> = { ready: "completed", failed: "failed", stopped: "stopped", closed: "closed" };
const compact = (v: string, len = 100) => v.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(-len);
const arraysEqual = <T,>(a: readonly T[], b: readonly T[]) => a === b || (a.length === b.length && a.every((v, i) => v === b[i]));
const recordsEqual = (a: Record<string, string> | undefined, b: Record<string, string>) =>
  Boolean(a) && Object.keys(a!).length === Object.keys(b).length && Object.keys(a!).every((k) => a![k] === b[k]);

export function updateAgentTerminal(previous: AgentTerminalState | null, update: {
  topicId: string; messages?: readonly P.ChatDisplayItem[]; live?: P.LiveStreamState; tickets?: readonly P.TicketCardView[];
}): AgentTerminalState {
  const initial = !previous || previous.topicId !== update.topicId;
  const state: AgentTerminalState = initial
    ? { topicId: update.topicId, entries: [], sequence: 0, messagesSeen: [], messagesLoaded: false, liveLoaded: false, busy: false, tools: {}, activeToolIds: [] }
    : { ...previous };
  let changed = initial;
  let toolsCloned = initial;
  let toolsMutated = false;

  const set = <K extends keyof AgentTerminalState>(key: K, val: AgentTerminalState[K]) => {
    if (state[key] === val) return;
    state[key] = val;
    changed = true;
  };
  const mutableTools = () => {
    if (!toolsCloned) {
      state.tools = { ...state.tools };
      toolsCloned = true;
    }
    toolsMutated = true;
    changed = true;
    return state.tools;
  };
  const settled = (id: string, s?: Settlement) => (s ? { outcome: s.outcome, eventId: s.eventId ?? `${id}:${s.outcome}`, eventAt: s.eventAt ?? Date.now() } : {});
  const append = (text: string, tone: AgentTerminalEntry["tone"], s?: Settlement): string => {
    const id = `${state.topicId}:${++state.sequence}`;
    state.entries = [...state.entries, { id, text, tone, ...settled(id, s) }].slice(-80);
    changed = true;
    return id;
  };
  const stage = (key: string, text: string, tone: AgentTerminalEntry["tone"], s?: Settlement) => {
    const cur = state.stage === key ? state.entries.find((e) => e.id === state.stageEntryId) : undefined;
    if (cur) {
      const same = s ? cur.outcome === s.outcome && cur.eventId === (s.eventId ?? `${cur.id}:${s.outcome}`) : cur.outcome === undefined;
      if (cur.text === text && cur.tone === tone && same) return;
      state.entries = state.entries.map((e) => (e.id === state.stageEntryId ? { ...e, text, tone, ...settled(e.id, s) } : e));
      changed = true;
      return;
    }
    state.stageEntryId = append(text, tone, s);
    state.stage = key;
    changed = true;
  };
  const tool = (callId: string, name: string) => {
    if (state.tools[callId]) return;
    stage(`tool:${callId}`, t(`调用工具 · ${compact(name)}`, `Tool call · ${compact(name)}`), "tool");
    mutableTools()[callId] = { name, ended: false, order: state.sequence };
  };

  if (update.live?.busy && !state.busy) {
    append(t("开始执行", "Started execution"), "info");
    set("stage", undefined);
    set("failure", undefined);
    set("thinking", undefined);
    set("replying", false);
  }

  if (update.messages) {
    const seen = new Set(state.messagesSeen);
    const lastUser = update.messages.findLastIndex((m) => m.role === "user");
    const recent = state.messagesLoaded ? update.messages : update.messages.slice(lastUser >= 0 ? lastUser : -1);
    for (const msg of recent) {
      if (seen.has(msg.id) || msg.role !== "assistant") continue;
      if (msg.thinking && msg.thinking !== state.thinking) {
        stage(`message-thinking:${msg.id}`, t(`思考中 · ${compact(msg.thinking)}`, `Thinking · ${compact(msg.thinking)}`), "thinking");
        set("thinking", msg.thinking);
      }
      for (const call of msg.toolCalls ?? []) tool(call.id, call.name);
      if (msg.text.trim()) {
        set("latestReplyId", msg.id);
        set("failure", undefined);
        stage(`message-reply:${msg.id}`, t("生成回复", "Generating reply"), "output");
      }
    }
    const nextSeen = update.messages.map((m) => m.id).slice(-200);
    if (!arraysEqual(state.messagesSeen, nextSeen)) set("messagesSeen", nextSeen);
    set("messagesLoaded", true);
  }

  if (update.live) {
    const { live } = update;
    if (live.retrying) {
      const retry = `${live.retrying.attempt}:${live.retrying.at}`;
      if (state.retry !== retry) {
        stage(`retry:${retry}`, t(`重试 · 第 ${live.retrying.attempt} 次`, `Retry · Attempt ${live.retrying.attempt}`), "info");
        set("retry", retry);
      }
    }
    if (live.streamingThinking && live.streamingThinking !== state.thinking) {
      stage("thinking", t(`思考中 · ${compact(live.streamingThinking)}`, `Thinking · ${compact(live.streamingThinking)}`), "thinking");
    } else if (!live.streamingThinking && live.busy && !live.activeTools.length && !live.streamingText && !live.retrying) {
      stage("thinking", t("思考中", "Thinking"), "thinking");
    }
    for (const a of live.activeTools) {
      tool(a.callId, a.name);
      const output = a.outputTail && compact(a.outputTail);
      if (output && state.tools[a.callId]!.output !== output) {
        const prior = state.tools[a.callId]!;
        let outputEntryId = prior.outputEntryId;
        const text = t(`工具输出 · ${output}`, `Tool output · ${output}`);
        if (outputEntryId && state.entries.some((e) => e.id === outputEntryId)) {
          state.entries = state.entries.map((e) => (e.id === outputEntryId ? { ...e, text } : e));
          changed = true;
        } else outputEntryId = append(text, "output");
        mutableTools()[a.callId] = { ...prior, output, outputEntryId, order: state.sequence };
      }
    }
    const activeIds = new Set(live.activeTools.map((a) => a.callId));
    for (const callId of live.busy ? state.activeToolIds : Object.keys(state.tools)) {
      const ended = state.tools[callId];
      if (ended && !ended.ended && !activeIds.has(callId)) {
        stage(`tool-end:${callId}`, t(`调用结束 · ${compact(ended.name)}`, `Tool finished · ${compact(ended.name)}`), "tool");
        mutableTools()[callId] = { ...ended, ended: true, order: state.sequence };
      }
    }
    const nextActive = [...activeIds];
    if (!arraysEqual(state.activeToolIds, nextActive)) set("activeToolIds", nextActive);
    if (live.streamingText && !state.replying) stage("reply", t("生成回复", "Generating reply"), "output");
    if (!live.busy) {
      if (live.runFailure) {
        const sig = JSON.stringify(live.runFailure);
        if (sig !== state.failure) {
          const err = describeLocalizedKuloError(live.runFailure);
          const label = err.isUserAbort ? t("已停止", "Stopped") : t(`执行失败 · ${compact(err.title)}`, `Execution failed · ${compact(err.title)}`);
          stage("settled", label, err.isUserAbort ? "info" : "error", { outcome: err.isUserAbort ? "stopped" : "failed" });
          set("failure", sig);
        }
        set("settledReplyId", state.latestReplyId);
      } else if (!state.failure && (state.busy || (state.latestReplyId !== undefined && state.latestReplyId !== state.settledReplyId))) {
        stage("settled", t("执行完成", "Execution completed"), "done", { outcome: "completed" });
        set("settledReplyId", state.latestReplyId);
      }
    }
    set("busy", live.busy);
    set("thinking", live.streamingThinking);
    set("replying", Boolean(live.streamingText));
    set("liveLoaded", true);
  }

  if (update.tickets) {
    const matching = update.tickets.filter((tk) => (tk.originTopicId ?? "root") === update.topicId);
    const sigs = Object.fromEntries(matching.map((tk) => [tk.id, JSON.stringify([tk.status, taskStatusLabel(tk), taskSummary(tk), tk.latestReport?.at ?? null, tk.stoppedReason ?? null])]));
    const shown = state.ticketsSeen
      ? matching.filter((tk) => state.ticketsSeen![tk.id] !== sigs[tk.id])
      : [
          ...matching.filter((tk) => ACTIVE_TICKET_STATUS.has(tk.status)).sort((a, b) => a.updatedAt - b.updatedAt).slice(-5),
          ...matching.filter((tk) => Boolean(TICKET_OUTCOME[tk.status])).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 1),
        ].sort((a, b) => a.updatedAt - b.updatedAt);
    for (const tk of shown) {
      const summary = taskSummary(tk);
      const outcome = TICKET_OUTCOME[tk.status];
      const eventAt = tk.status === "ready" ? (tk.completedAt ?? tk.latestReport?.at ?? tk.updatedAt) : tk.updatedAt;
      append(
        `${taskStatusLabel(tk)} · ${compact(summary === tk.title ? tk.title : `${tk.title} · ${summary}`)}`,
        tk.status === "failed" ? "error" : tk.status === "ready" ? "done" : "info",
        outcome ? { outcome, eventAt, eventId: `ticket:${tk.id}:${outcome}:${eventAt}` } : undefined,
      );
    }
    if (!recordsEqual(state.ticketsSeen, sigs)) set("ticketsSeen", sigs);
  }

  if (!changed) return previous!;
  if (toolsMutated) {
    const active = new Set(state.activeToolIds);
    const entries = Object.entries(state.tools);
    const inactive = entries.filter(([id]) => !active.has(id));
    if (inactive.length > 80) state.tools = Object.fromEntries([...inactive.sort((a, b) => b[1].order - a[1].order).slice(0, 80), ...entries.filter(([id]) => active.has(id))]);
  }
  return state;
}
