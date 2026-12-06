import type { Dispatch, FocusEvent, PointerEvent, SetStateAction } from "react";
import type * as P from "@kulo/protocol";
import { translate as t } from "../../kulo-i18n";

type Tk = P.TicketCardView;
export type TaskTone = "ask" | "run" | "fail" | "done" | "wait";
export type TaskTiming = Pick<P.TicketRecord, "status" | "createdAt" | "updatedAt" | "startedRunningAt" | "accumulatedRunningMs" | "completedAt" | "queuedAt" | "waiting">;
export type GroupedTaskCards = { current: Tk[]; other: Tk[] };
export type TaskRow = { ticket: Tk; present: boolean; enter: boolean; instantExit?: boolean };

const WAIT_LABELS: Record<string, [string, string]> = {
  user: ["等待确认", "Awaiting confirmation"],
  coordinator: ["主脑研判中", "Coordinating"],
  connection: ["等待连接", "Waiting for connection"],
  env: ["等待设备", "Waiting for device"],
  time: ["等待时间", "Waiting for scheduled time"],
  external: ["等待外部结果", "Waiting for external result"],
  project: ["等待项目", "Waiting for project"],
  quota: ["额度暂停", "Quota paused"],
};

const STATUS_LABELS: Record<P.TicketStatus, [string, string]> = {
  running: ["运行中", "Running"],
  queued: ["排队中", "Queued"],
  pausing: ["暂停中", "Pausing"],
  waiting: ["等待中", "Waiting"],
  blocked: ["问题待确认", "Needs your decision"],
  ready: ["已完成", "Completed"],
  failed: ["失败", "Failed"],
  stopped: ["已停止", "Stopped"],
  closed: ["已关闭", "Closed"],
};

export function updateIdSet(setter: Dispatch<SetStateAction<ReadonlySet<string>>>, id: string, add: boolean): void {
  setter((cur) => {
    if (add ? cur.has(id) : !cur.has(id)) return cur;
    const next = new Set(cur);
    if (add) next.add(id);
    else next.delete(id);
    return next;
  });
}

export function hoverFocusProps(
  id: string,
  setHover: Dispatch<SetStateAction<string | undefined>>,
  setFocus: Dispatch<SetStateAction<string | undefined>>,
) {
  return {
    onPointerEnter: (e: PointerEvent) => { if (e.pointerType !== "touch") setHover(id); },
    onPointerLeave: () => setHover((cur) => (cur === id ? undefined : cur)),
    onFocusCapture: () => setFocus(id),
    onBlurCapture: (e: FocusEvent) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocus((cur) => (cur === id ? undefined : cur));
    },
  };
}

export function formatExternalTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens < 0) return "0";
  const r = Math.round(tokens);
  const unit = r >= 1_000_000 ? [1_000_000, 10, "M"] as const : r >= 1_000 ? [1_000, 100, "k"] as const : null;
  if (!unit) return String(r);
  const v = r / unit[0];
  return `${v >= unit[1] || Number.isInteger(v) ? Math.round(v) : v.toFixed(1)}${unit[2]}`;
}

export function formatExternalContextUsage(usage?: P.ExternalAgentContextUsage): string | undefined {
  if (!usage || typeof usage.usedTokens !== "number" || !Number.isFinite(usage.usedTokens) || usage.usedTokens < 0) return undefined;
  const used = formatExternalTokenCount(usage.usedTokens);
  const win = usage.contextWindow;
  if (typeof win !== "number" || !Number.isFinite(win) || win <= 0) return t(`上下文 ${used}`, `Context ${used}`);
  const raw = typeof usage.percent === "number" && Number.isFinite(usage.percent) ? usage.percent : (usage.usedTokens / win) * 100;
  const pct = Math.max(0, Math.min(100, Math.round(raw)));
  const winLabel = formatExternalTokenCount(win);
  return t(`上下文 ${used} / ${winLabel} (${pct}%)`, `Context ${used} / ${winLabel} (${pct}%)`);
}

export const formatExternalSessionMode = (mode?: string) => (mode?.trim() ? t(`模式 ${mode.trim()}`, `Mode ${mode.trim()}`) : undefined);

export const compactTaskPaths = (text: string, tk: Pick<P.TicketRecord, "workspaceDir" | "scratchDir">) =>
  ([[tk.workspaceDir, t("工作目录", "Working directory")], [tk.scratchDir, t("草稿目录", "Scratch directory")]] as const)
    .filter((p): p is readonly [string, string] => Boolean(p[0]))
    .sort((a, b) => b[0].length - a[0].length)
    .reduce((v, [root, label]) => v.replaceAll(root, label), text);

export const taskIsRecovering = (tk: Pick<Tk, "status" | "recovery">) => tk.status === "failed" && tk.recovery?.state === "recovering";
export const isTaskUnfinished = (tk: Pick<Tk, "status">) =>
  tk.status === "queued" || tk.status === "running" || tk.status === "pausing" || tk.status === "waiting" || tk.status === "blocked";

export function ticketHasPendingWorkspaceApply(tk: Pick<P.TicketRecord, "status" | "workspaceStaging" | "externalExecution">): boolean {
  if (tk.status === "stopped" || tk.status === "closed") return false;
  const { workspaceStaging: ws, externalExecution: ext } = tk;
  return Boolean(
    (ws?.mode === "staged" && !ws.appliedAt && !ws.discardedAt && ws.stagedDiff?.hasChanges)
    || (ext?.workspaceMode === "staged" && !ext.stagedAppliedAt && ext.stagedDiff?.hasChanges),
  );
}

export const ticketWaitLabel = (w: Tk["waiting"]) => (w?.reason && WAIT_LABELS[w.reason] ? t(...WAIT_LABELS[w.reason]!) : t("等待中", "Waiting"));
export const ticketStatusLabel = (s: P.TicketStatus) => t(...STATUS_LABELS[s]);

export function taskStatusLabel(tk: Pick<Tk, "status" | "waiting" | "cleanupPending" | "recovery" | "externalAgentKind" | "pendingWorkspaceApply">): string {
  if (tk.cleanupPending) return t("清理待确认", "Cleanup pending");
  if (taskIsRecovering(tk)) return t("恢复中", "Recovering");
  if (tk.status === "failed" && tk.recovery?.state === "exhausted") return t("需处理", "Needs attention");
  if (tk.status === "ready" && tk.pendingWorkspaceApply) return t("待合入", "Pending merge");
  return tk.status === "waiting" ? ticketWaitLabel(tk.waiting) : ticketStatusLabel(tk.status);
}

export const ticketTone = (s: P.TicketStatus): TaskTone =>
  s === "running" || s === "pausing" ? "run" : s === "blocked" ? "ask" : s === "failed" ? "fail" : s === "ready" ? "done" : "wait";

export const isTicketQuotaPaused = (tk: Pick<Tk, "status" | "waiting">) => tk.status === "waiting" && tk.waiting?.reason === "quota";
export const isTicketRunHealthStuck = (tk: Pick<Tk, "status" | "runHealthStuck">) => Boolean(tk.runHealthStuck && tk.status !== "stopped" && tk.status !== "closed");
export const taskNeedsAttention = (tk: Tk) => Boolean(
  tk.cleanupPending || tk.pendingWorkspaceApply || (tk.status === "failed" && !taskIsRecovering(tk))
  || tk.status === "blocked" || (tk.status === "waiting" && (tk.waiting?.reason === "user" || tk.waiting?.reason === "quota")),
);
export const taskCompletedAt = (tk: Tk) => tk.completedAt ?? (tk.status === "ready" && tk.latestReport?.state === "ready" ? tk.latestReport.at : undefined);

export function taskHasExpired(tk: Tk, now: number, hours: number | null): boolean {
  if (hours === null || tk.status !== "ready" || taskNeedsAttention(tk)) return false;
  const done = taskCompletedAt(tk);
  return done !== undefined && now >= done + hours * 3_600_000;
}

export function taskRunningMs(tk: TaskTiming, now: number): number | undefined {
  const active = tk.status === "running" || tk.status === "pausing";
  if (tk.accumulatedRunningMs === undefined && (!active || tk.startedRunningAt === undefined)) return undefined;
  return Math.max(0, tk.accumulatedRunningMs ?? 0) + (active && tk.startedRunningAt !== undefined ? Math.max(0, now - tk.startedRunningAt) : 0);
}

function duration(ms: number): string {
  const mins = Math.floor(Math.max(0, ms) / 60_000);
  if (mins < 1) return t("不到 1 分钟", "Less than a minute");
  if (mins < 60) return `${mins}${t(" 分钟", " min")}`;
  const rem = mins % 60;
  return `${Math.floor(mins / 60)}${t(" 小时", " hr")}${rem ? ` ${rem}${t(" 分钟", " min")}` : ""}`;
}

export function taskDurationLabel(tk: TaskTiming, now: number): string | undefined {
  if (tk.status === "queued") return duration(now - (tk.queuedAt ?? tk.createdAt));
  if (tk.status === "waiting" || tk.status === "blocked") return tk.waiting ? duration(now - tk.waiting.since) : undefined;
  const ms = taskRunningMs(tk, now);
  return ms === undefined ? undefined : duration(ms);
}

export function taskTimeLabel(tk: TaskTiming, now: number): string {
  const elapsed = taskDurationLabel(tk, now);
  if (tk.status === "queued") return t("已排队 ", "Queued for ") + elapsed!;
  if (tk.status === "waiting" || tk.status === "blocked") return elapsed ? t("已等待 ", "Waiting for ") + elapsed : t("等待中", "Waiting");
  const active = tk.status === "running" || tk.status === "pausing";
  if (elapsed === undefined) return active ? t("运行中", "Running") : t("用时未记录", "Duration not recorded");
  return (active ? t("已运行 ", "Running for ") : t("用时 ", "Took ")) + elapsed;
}

export const taskSummary = (tk: Tk) => tk.userSummary?.trim() || tk.title;
export const taskRank = (tk: Tk) =>
  taskNeedsAttention(tk) ? 0 : taskIsRecovering(tk) || tk.status === "running" || tk.status === "pausing" ? 1 : tk.status === "queued" ? 2 : tk.status === "waiting" ? 3 : 4;
export const normalizeTaskTopicId = (topicId?: string) => topicId ?? "root";
export const sameTaskRecoveryScope = (a: Pick<Tk, "originTopicId" | "projectId">, b: Pick<Tk, "originTopicId" | "projectId">) =>
  normalizeTaskTopicId(a.originTopicId) === normalizeTaskTopicId(b.originTopicId) && a.projectId === b.projectId;

function walkSupersededFailed(byId: ReadonlyMap<string, Tk>, root: Tk, skipClosed: boolean, visit: (id: string) => void): void {
  if (!root.supersedes?.length) return;
  const seen = new Set([root.id]);
  const stack = [...root.supersedes];
  while (stack.length) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const anc = byId.get(id);
    if (!anc || (skipClosed && anc.status === "closed") || !sameTaskRecoveryScope(root, anc)) continue;
    if (anc.status === "failed") visit(anc.id);
    if (anc.supersedes?.length) stack.push(...anc.supersedes);
  }
}

export function collectSupersededFailureIds(tickets: readonly Tk[]): Set<string> {
  const byId = new Map(tickets.map((tk) => [tk.id, tk]));
  const out = new Set<string>();
  for (const tk of tickets) if (tk.status !== "closed" && tk.status !== "stopped") walkSupersededFailed(byId, tk, false, (id) => out.add(id));
  return out;
}

export function expandClearAllTicketIds(allTickets: readonly Tk[], visibleTickets: readonly Tk[]): string[] {
  const byId = new Map(allTickets.map((tk) => [tk.id, tk]));
  const seen = new Set(visibleTickets.map((tk) => tk.id));
  for (const tk of visibleTickets) walkSupersededFailed(byId, tk, true, (id) => seen.add(id));
  return [...seen];
}

export function groupVisibleTaskCards(visible: readonly Tk[], activeTopicId: string): GroupedTaskCards {
  const active = normalizeTaskTopicId(activeTopicId);
  const current: Tk[] = [];
  const other: Tk[] = [];
  for (const tk of visible) (normalizeTaskTopicId(tk.originTopicId) === active ? current : other).push(tk);
  return { current, other };
}

export function buildTopicTitleMap(topics?: readonly P.TopicSummary[], mainChatTitle?: string): ReadonlyMap<string, string> | undefined {
  const main = mainChatTitle?.trim();
  if (!topics && !main) return undefined;
  const titles = new Map<string, string>();
  for (const topic of topics ?? []) {
    if (topic.deletedAt !== undefined) continue;
    const label = (topic.master || topic.id === "root" ? main : undefined) || topic.title.trim();
    if (!label) continue;
    titles.set(topic.id, label);
    if (topic.master && !titles.has("root")) titles.set("root", label);
  }
  if (main && !titles.has("root")) titles.set("root", main);
  return titles;
}

export function visibleTaskCards(tickets: readonly Tk[], now: number, hours: number | null, protectedIds: ReadonlySet<string> = new Set()): Tk[] {
  const sup = collectSupersededFailureIds(tickets);
  return tickets
    .filter((tk) => tk.status !== "closed" && (!sup.has(tk.id) || protectedIds.has(tk.id)) && (!taskHasExpired(tk, now, hours) || protectedIds.has(tk.id)))
    .sort((a, b) => taskRank(a) - taskRank(b)
      || (a.status === "ready" && b.status === "ready" ? (taskCompletedAt(b) ?? b.createdAt) - (taskCompletedAt(a) ?? a.createdAt) : b.createdAt - a.createdAt)
      || a.id.localeCompare(b.id));
}

export function scopeTickets(tickets: readonly Tk[], scope: "topic" | "project" | "all", activeTopicId: string, activeProjectId?: string): Tk[] {
  if (scope === "all") return [...tickets];
  if (scope === "project" && activeProjectId) return tickets.filter((tk) => tk.projectId === activeProjectId);
  return tickets.filter((tk) => normalizeTaskTopicId(tk.originTopicId) === normalizeTaskTopicId(activeTopicId));
}

export function reconcileTaskRows(previous: readonly TaskRow[], desired: readonly Tk[], freshIds: ReadonlySet<string>): TaskRow[] {
  const ids = new Set(desired.map((tk) => tk.id));
  const prevMap = new Map(previous.map((r) => [r.ticket.id, r]));
  const rows: TaskRow[] = desired.map((ticket) => ({ ticket, present: true, enter: prevMap.get(ticket.id)?.enter ?? freshIds.has(ticket.id) }));
  for (let i = 0; i < previous.length; i++) {
    const row = previous[i]!;
    if (ids.has(row.ticket.id)) continue;
    const nextId = previous.slice(i + 1).find((n) => ids.has(n.ticket.id))?.ticket.id;
    const idx = nextId ? rows.findIndex((n) => n.ticket.id === nextId) : -1;
    rows.splice(idx < 0 ? rows.length : idx, 0, { ...row, present: false });
  }
  return rows;
}
