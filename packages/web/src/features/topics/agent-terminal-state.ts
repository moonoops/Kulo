import type * as P from "@kulo/protocol";
import { describeLocalizedKuloError } from "../../kulo-error";
import { translate as t } from "../../kulo-i18n";
import { taskStatusLabel, taskSummary } from "../tasks/task-model";

export interface AgentTerminalEntry {
  id: string; text: string; tone: "info" | "thinking" | "tool" | "output" | "done" | "error";
  outcome?: "completed" | "failed" | "stopped" | "closed"; eventId?: string; eventAt?: number;
}
type Tone = AgentTerminalEntry["tone"];
type Settle = { outcome: NonNullable<AgentTerminalEntry["outcome"]>; eventId?: string; eventAt?: number };
type ToolRec = { name: string; ended: boolean; output?: string; outId?: string };
export interface AgentTerminalState {
  topicId: string; entries: readonly AgentTerminalEntry[]; tools: Record<string, ToolRec>;
  n: number; busy: boolean; at: readonly string[]; ms?: readonly number[];
  sg?: string; si?: string; lr?: number; sr?: number; fl?: string; th?: string;
  rp?: boolean; rt?: string; ts?: Record<string, string>;
}
const ACTIVE_TK = new Set<P.TicketStatus>(["queued", "running", "pausing", "waiting", "blocked"]);
const TK_OUT: Partial<Record<P.TicketStatus, Settle["outcome"]>> = { ready: "completed", failed: "failed", stopped: "stopped", closed: "closed" };
const compact = (v: string, n = 100) => v.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(-n);
const same = (a: unknown, b: unknown) => a === b || (typeof a === "object" && a !== null && JSON.stringify(a) === JSON.stringify(b));
const fmt = (zh: string, en: string, v: string) => t(`${zh} · ${compact(v)}`, `${en} · ${compact(v)}`);

export function updateAgentTerminal(prev: AgentTerminalState | null, { topicId, messages, live, tickets }: {
  topicId: string; messages?: readonly P.ChatDisplayItem[]; live?: P.LiveStreamState; tickets?: readonly P.TicketCardView[];
}): AgentTerminalState {
  const init = !prev || prev.topicId !== topicId;
  const s: AgentTerminalState = init ? { topicId, entries: [], tools: {}, n: 0, busy: false, at: [] } : { ...prev };
  let ch = init;
  let tMut = false;
  const patch = (n: Partial<AgentTerminalState>) => {
    for (const [k, v] of Object.entries(n) as [keyof AgentTerminalState, never][]) if (!same(s[k], v)) {
      s[k] = v;
      ch = true;
    }
  };
  const setTool = (id: string, val: ToolRec) => {
    if (!tMut && !init) s.tools = { ...s.tools };
    delete s.tools[id];
    s.tools[id] = val;
    ch = tMut = true;
  };
  const put = (text: string, tone: Tone, key?: string, st?: Settle, repId?: string) => {
    const cid = key !== undefined ? (s.sg === key ? s.si : undefined) : repId;
    const cur = cid ? s.entries.find((e) => e.id === cid) : undefined;
    const id = cur?.id ?? `${topicId}:${++s.n}`;
    const next: AgentTerminalEntry = { id, text, tone, ...(st ? { outcome: st.outcome, eventId: st.eventId ?? `${id}:${st.outcome}`, eventAt: st.eventAt ?? Date.now() } : {}) };
    if (!cur || cur.text !== text || cur.tone !== tone || cur.outcome !== next.outcome || cur.eventId !== next.eventId) {
      s.entries = cur ? s.entries.map((e) => (e.id === id ? next : e)) : [...s.entries, next].slice(-80);
      ch = true;
    }
    if (key !== undefined) patch({ sg: key, si: id });
    return id;
  };
  const addTool = (id: string, name: string) => {
    if (s.tools[id]) return;
    put(fmt("调用工具", "Tool call", name), "tool", `t:${id}`);
    setTool(id, { name, ended: false });
  };
  const repLbl = t("生成回复", "Generating reply");
  if (live?.busy && !s.busy) {
    put(t("开始执行", "Started execution"), "info");
    patch({ sg: undefined, fl: undefined, th: undefined, rp: false });
  }
  if (messages) {
    const seen = new Set(s.ms);
    const lu = messages.findLastIndex((m) => m.role === "user");
    for (const m of s.ms ? messages : messages.slice(lu >= 0 ? lu : -1)) {
      if (seen.has(m.id) || m.role !== "assistant") continue;
      if (m.thinking && m.thinking !== s.th) {
        put(fmt("思考中", "Thinking", m.thinking), "thinking", `mt:${m.id}`);
        patch({ th: m.thinking });
      }
      for (const c of m.toolCalls ?? []) addTool(c.id, c.name);
      if (m.text.trim()) {
        patch({ lr: m.id, fl: undefined });
        put(repLbl, "output", `mr:${m.id}`);
      }
    }
    patch({ ms: messages.map((m) => m.id).slice(-200) });
  }
  if (live) {
    const rt = live.retrying ? `${live.retrying.attempt}:${live.retrying.at}` : undefined;
    if (rt && s.rt !== rt) {
      put(t(`重试 · 第 ${live.retrying!.attempt} 次`, `Retry · Attempt ${live.retrying!.attempt}`), "info", `r:${rt}`);
      patch({ rt });
    }
    if (live.streamingThinking && live.streamingThinking !== s.th) put(fmt("思考中", "Thinking", live.streamingThinking), "thinking", "tk");
    else if (!live.streamingThinking && live.busy && !live.activeTools.length && !live.streamingText && !live.retrying) put(t("思考中", "Thinking"), "thinking", "tk");
    for (const a of live.activeTools) {
      addTool(a.callId, a.name);
      const out = a.outputTail && compact(a.outputTail);
      const pr = s.tools[a.callId]!;
      if (out && pr.output !== out) setTool(a.callId, { ...pr, output: out, outId: put(fmt("工具输出", "Tool output", out), "output", undefined, undefined, pr.outId) });
    }
    const aIds = new Set(live.activeTools.map((a) => a.callId));
    for (const id of live.busy ? s.at : Object.keys(s.tools)) {
      const te = s.tools[id];
      if (!te || te.ended || aIds.has(id)) continue;
      put(fmt("调用结束", "Tool finished", te.name), "tool", `te:${id}`);
      setTool(id, { ...te, ended: true });
    }
    if (live.streamingText && !s.rp) put(repLbl, "output", "rp");
    if (!live.busy) {
      if (live.runFailure) {
        const sig = JSON.stringify(live.runFailure);
        if (sig !== s.fl) {
          const e = describeLocalizedKuloError(live.runFailure);
          put(e.isUserAbort ? t("已停止", "Stopped") : fmt("执行失败", "Execution failed", e.title), e.isUserAbort ? "info" : "error", "st", { outcome: e.isUserAbort ? "stopped" : "failed" });
          patch({ fl: sig });
        }
        patch({ sr: s.lr });
      } else if (!s.fl && (s.busy || (s.lr !== undefined && s.lr !== s.sr))) {
        put(t("执行完成", "Execution completed"), "done", "st", { outcome: "completed" });
        patch({ sr: s.lr });
      }
    }
    patch({ at: [...aIds], busy: live.busy, th: live.streamingThinking, rp: !!live.streamingText });
  }
  if (tickets) {
    const match = tickets.filter((tk) => (tk.originTopicId ?? "root") === topicId);
    const sigs = Object.fromEntries(match.map((tk) => [tk.id, JSON.stringify([tk.status, taskStatusLabel(tk), taskSummary(tk), tk.latestReport?.at ?? null, tk.stoppedReason ?? null])]));
    const asc = (a: P.TicketCardView, b: P.TicketCardView) => a.updatedAt - b.updatedAt;
    const shown = s.ts ? match.filter((tk) => s.ts![tk.id] !== sigs[tk.id]) : [
      ...match.filter((tk) => ACTIVE_TK.has(tk.status)).sort(asc).slice(-5),
      ...match.filter((tk) => tk.status in TK_OUT).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 1),
    ].sort(asc);
    for (const tk of shown) {
      const { status: st, title } = tk;
      const sum = taskSummary(tk);
      const out = TK_OUT[st];
      const at = st === "ready" ? (tk.completedAt ?? tk.latestReport?.at ?? tk.updatedAt) : tk.updatedAt;
      put(`${taskStatusLabel(tk)} · ${compact(sum === title ? title : `${title} · ${sum}`)}`, st === "failed" ? "error" : st === "ready" ? "done" : "info", undefined,
        out ? { outcome: out, eventAt: at, eventId: `ticket:${tk.id}:${out}:${at}` } : undefined);
    }
    patch({ ts: sigs });
  }
  if (!ch) return prev!;
  if (tMut) {
    const list = Object.entries(s.tools);
    const inact = list.filter(([id]) => !s.at.includes(id));
    if (inact.length > 80) s.tools = Object.fromEntries([...inact.slice(-80), ...list.filter(([id]) => s.at.includes(id))]);
  }
  return s;
}
