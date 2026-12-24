import type { Dispatch, FocusEvent, PointerEvent, SetStateAction } from "react";
import type * as P from "@kulo/protocol";
import { previewText } from "@kulo/protocol";
import { translate as t } from "../../kulo-i18n";

type Tk = P.TicketCardView;
type StatusTk = Partial<Tk> & Pick<Tk, "status">;
type Timing = StatusTk & { createdAt: number };
type StrSet = Dispatch<SetStateAction<string | undefined>>;
export type IdSet = ReadonlySet<string>;
export type TaskTone = "ask" | "run" | "fail" | "done" | "wait" | "draft";
export type TaskRow = { ticket: Tk; present: boolean; enter: boolean; instantExit?: boolean };
export interface TaskChatReturn { topicId: string; top: number; requested: boolean }

export const composerDraftKey = (topicId: string, ticketId?: string) => (ticketId ? `ticket:${ticketId}` : `topic:${topicId}`);
export const restoreComposerDraft = (drafts: Record<string, string>, key: string, text: string) => ({
  ...drafts, [key]: drafts[key] ? `${text}\n${drafts[key]}`.trim() : text,
});
export const resolveTaskChatReturn = (captured: TaskChatReturn | null, topicId: string, projectionOpen: boolean, settingsOpen: boolean) =>
  !captured || settingsOpen || captured.topicId !== topicId ? { captured: null, restore: null }
  : projectionOpen ? { captured, restore: null }
  : { captured: null, restore: captured.requested ? captured : null };
export function restoredChatScroll(top: number, scrollHeight: number, clientHeight: number) {
  const scrollTop = Math.max(0, Math.min(top, scrollHeight - clientHeight));
  const dist = Math.max(0, scrollHeight - clientHeight - scrollTop);
  return { scrollTop, nearBottom: dist < 120, showToBottom: dist > 180 };
}

const WAIT: Record<string, [string, string]> = {
  user: ["等待确认", "Awaiting confirmation"], coordinator: ["主脑研判中", "Coordinating"],
  connection: ["等待连接", "Waiting for connection"], env: ["等待设备", "Waiting for device"],
  time: ["等待时间", "Waiting for scheduled time"], external: ["等待外部结果", "Waiting for external result"],
  project: ["等待项目", "Waiting for project"], quota: ["额度暂停", "Quota paused"],
};
const STATUS: Record<P.TicketStatus, [string, string]> = {
  running: ["运行中", "Running"], queued: ["排队中", "Queued"], pausing: ["暂停中", "Pausing"],
  waiting: ["等待中", "Waiting"], blocked: ["问题待确认", "Needs your decision"], ready: ["已完成", "Completed"],
  failed: ["失败", "Failed"], stopped: ["已停止", "Stopped"], closed: ["已关闭", "Closed"],
};
const UNFINISHED = new Set<P.TicketStatus>(["queued", "running", "pausing", "waiting", "blocked"]);
const isRun = (s: P.TicketStatus) => s === "running" || s === "pausing";
const isWait = (s: P.TicketStatus) => s === "waiting" || s === "blocked";
const isClosed = (s: P.TicketStatus) => s === "stopped" || s === "closed";
const isNum = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
const norm = (id?: string) => id ?? "root";

export const normalizeTaskTopicId = norm;
export const labelFor = (zh: string, en: string, name?: string) => `${t(zh, en)}${name ?? ""}`;
export const idSet = (ids: readonly (string | undefined)[]) => new Set(ids.filter((x): x is string => Boolean(x)));
export const focusLater = (getEl: () => Element | null | undefined) =>
  requestAnimationFrame(() => (getEl() as HTMLElement | null)?.focus({ preventScroll: true }));
export async function runGuarded(fn: () => Promise<void>, onErr: (m: string | null) => void, fb: string, done: () => void) {
  onErr(null);
  try {
    await fn();
  } catch (e) {
    onErr(e instanceof Error ? e.message : fb);
  } finally {
    done();
  }
}
export const updateIdSet = (set: Dispatch<SetStateAction<IdSet>>, id: string, add: boolean) =>
  set((cur) => (cur.has(id) === add ? cur : new Set(add ? [...cur, id] : [...cur].filter((x) => x !== id))));
export const hoverFocusProps = (id: string, setHov: StrSet, setFoc: StrSet) => ({
  onPointerEnter: (e: PointerEvent) => void (e.pointerType !== "touch" && setHov(id)),
  onPointerLeave: () => setHov((c) => (c === id ? undefined : c)),
  onFocusCapture: () => setFoc(id),
  onBlurCapture: (e: FocusEvent) => void (!e.currentTarget.contains(e.relatedTarget as Node | null) && setFoc((c) => (c === id ? undefined : c))),
});

function fmtTok(n: number) {
  if (!isNum(n) || n < 0) return "0";
  const r = Math.round(n);
  const [d, lim, u] = r >= 1e6 ? [1e6, 10, "M"] : r >= 1e3 ? [1e3, 100, "k"] : [0, 0, ""];
  const v = d ? r / d : r;
  return d ? `${v >= lim || Number.isInteger(v) ? Math.round(v) : v.toFixed(1)}${u}` : `${r}`;
}
export function formatExternalContextUsage(u?: P.ExternalAgentContextUsage) {
  const { usedTokens: used, contextWindow: w } = u ?? {};
  if (!isNum(used) || used < 0) return;
  const pfx = `${t("上下文", "Context")} ${fmtTok(used)}`;
  if (!isNum(w) || w <= 0) return pfx;
  const pct = Math.max(0, Math.min(100, Math.round(isNum(u!.percent) ? u!.percent : (used / w) * 100)));
  return `${pfx} / ${fmtTok(w)} (${pct}%)`;
}
export const formatExternalSessionMode = (mode?: string) => (mode?.trim() ? `${t("模式", "Mode")} ${mode.trim()}` : undefined);
export function compactTaskPaths(text: string, { workspaceDir: w, scratchDir: s }: { workspaceDir?: string; scratchDir?: string }) {
  const ps: [string | undefined, string][] = [[w, t("工作目录", "Working directory")], [s, t("草稿目录", "Scratch directory")]];
  if ((s?.length ?? 0) > (w?.length ?? 0)) ps.reverse();
  return ps.reduce((v, [r, l]) => (r ? v.replaceAll(r, l) : v), text);
}

const isRec = (tk: StatusTk) => tk.status === "failed" && tk.recovery?.state === "recovering";
export const hasUndeliveredResult = (tk: StatusTk) => tk.status === "ready" && tk.resultDelivery === "withheld";
export const taskReviewTitle = (review: Tk["resultReview"]) =>
  review?.state === "unread" ? t("有一项结果待查看", "One result to review")
  : review?.state === "stopped" ? t("该任务已停止", "This task has stopped")
  : review?.state === "unavailable" ? t("访问权限已变更", "Access changed")
  : t("任务结果", "Task result");
const needAttn = (tk: Tk) => Boolean(
  tk.resultReview?.state === "unread" || tk.cleanupPending || tk.pendingWorkspaceApply || (tk.status === "failed" && !isRec(tk)) || isWaitingUser(tk)
  || isWaitingExternalPermissionUser(tk) || isTicketQuotaPaused(tk),
);
const doneAt = (tk: StatusTk) => tk.completedAt ?? (tk.status === "ready" && tk.latestReport?.state === "ready" ? tk.latestReport.at : undefined)
  ?? (tk.resultReview ? tk.updatedAt : undefined);
const endedAt = (tk: StatusTk): number | undefined =>
  tk.status === "ready" ? doneAt(tk)
  : tk.status === "stopped" ? (tk.stoppedAt ?? tk.updatedAt)
  : tk.status === "failed" && !isRec(tk) ? (tk.latestReport?.state === "failed" ? tk.latestReport.at : tk.updatedAt)
  : tk.status === "closed" ? (tk.closure?.at ?? tk.completedAt ?? tk.stoppedAt ?? tk.updatedAt)
  : undefined;
// A retained draft still owns unmerged work even though no decision is due.
export const isRetainedDraft = (tk: StatusTk) => tk.status === "ready" && Boolean(tk.stagedDraft || tk.handoff?.stagedDraft);
const isExpirable = (tk: StatusTk) => (tk.status === "ready" && !isRetainedDraft(tk)) || tk.status === "stopped";
export const taskIsRecovering = isRec;
export const taskNeedsAttention = needAttn;
export const taskCompletedAt = doneAt;
export const taskEndedAt = endedAt;
export const isTaskUnfinished = (tk: StatusTk) => UNFINISHED.has(tk.status);
export const isPendingMerge = (tk: StatusTk) => tk.status === "ready" && Boolean(tk.pendingWorkspaceApply);
export const hasUnmergedChanges = (tk: StatusTk) => isPendingMerge(tk) || isRetainedDraft(tk);
export const isWaitingUser = (tk: StatusTk) => tk.status === "blocked" || (tk.status === "waiting" && tk.waiting?.reason === "user");
export const isWaitingExternalPermission = (tk: StatusTk) => tk.status === "running" && Boolean(tk.pendingExternalPermission?.count);
export const isWaitingExternalPermissionUser = (tk: StatusTk) => tk.status === "running" && Boolean(tk.pendingExternalPermission?.awaitingUser);
export const isTicketQuotaPaused = (tk: StatusTk) => tk.status === "waiting" && tk.waiting?.reason === "quota";
export const canResumeTask = ({ handoff }: Pick<Tk, "handoff">) =>
  !handoff || handoff.actions.includes("steer") || handoff.actions.includes("answer");
export const isTicketRunHealthStuck = (tk: StatusTk) => Boolean(tk.runHealthStuck && !isClosed(tk.status));
export const ticketHasPendingWorkspaceApply = ({ status, workspaceStaging: w, externalExecution: e }: Partial<P.TicketRecord> & Pick<P.TicketRecord, "status">) =>
  !isClosed(status) && Boolean(
    (w?.mode === "staged" && !w.appliedAt && !w.discardedAt && w.stagedDiff?.hasChanges)
    || (e?.workspaceMode === "staged" && !e.stagedAppliedAt && e.stagedDiff?.hasChanges),
  );
export const ticketWaitLabel = (w: Tk["waiting"]) => t(...(w?.reason && WAIT[w.reason] ? WAIT[w.reason]! : STATUS.waiting));
export const ticketStatusLabel = (s: P.TicketStatus) => t(...STATUS[s]);
const draftLabel = () => t("已拒绝，草稿已保留", "Declined, draft saved");
export function handoffLabel(h: P.TicketHandoffView) {
  const executor = h.confirmedModelId || h.executor;
  switch (h.stage) {
    case "queued": return t("等待接单", "Queued");
    case "running": return executor ? t(`已交给 ${executor}`, `Assigned to ${executor}`) : t("执行中", "Running");
    case "verifying": return t("正在核实上次执行", "Checking previous run");
    case "needs_input": return h.actions.includes("answer") ? t("需要补充信息", "Needs input") : t("待核查", "Needs review");
    case "needs_permission": return t("需要允许操作", "Needs permission");
    case "reviewing": return t(`${h.owner || "负责人"} 正在验收`, `${h.owner || "Owner"} reviewing`);
    case "staged": return h.stagedDraft ? draftLabel() : t("已暂存，尚未应用", "Staged, not applied");
    case "applied": return t("已应用到项目", "Applied to project");
    case "delivered": return t("已回报", "Reported");
    case "failed": return t("执行失败", "Failed");
    case "stopping": return t("正在停止", "Stopping");
    case "stopped": return t("已停止", "Stopped");
  }
}
export const taskStatusLabel = (tk: StatusTk) =>
  tk.resultReview?.state === "unread" ? t("待查看", "To review")
  : tk.resultReview?.state === "read" ? t("已查看", "Reviewed")
  : tk.resultReview?.state === "unavailable" ? t("不可用", "Unavailable")
  : tk.resultReview?.state === "stopped" ? t("已停止", "Stopped")
  : isRetainedDraft(tk) && !hasUndeliveredResult(tk) && !tk.cleanupPending ? draftLabel()
  : tk.handoff && !tk.cleanupPending && !hasUndeliveredResult(tk) && !isTicketQuotaPaused(tk) && !isRec(tk) ? handoffLabel(tk.handoff)
  : tk.cleanupPending ? t("清理待确认", "Cleanup pending")
  : isRec(tk) ? t("恢复中", "Recovering")
  : tk.status === "failed" && tk.recovery?.state === "exhausted" ? t("需处理", "Needs attention")
  : isPendingMerge(tk) ? t("待合入", "Pending merge")
  : hasUndeliveredResult(tk) ? t("结果未回传", "Result not delivered")
  : isWaitingExternalPermissionUser(tk) ? t("等待确认", "Awaiting confirmation")
  : isWaitingExternalPermission(tk) ? t("等待授权", "Awaiting permission")
  : tk.status === "waiting" ? ticketWaitLabel(tk.waiting) : ticketStatusLabel(tk.status);
export const ticketTone = (s: P.TicketStatus): TaskTone =>
  isRun(s) ? "run" : s === "blocked" ? "ask" : s === "failed" ? "fail" : s === "ready" ? "done" : "wait";
export const taskRailTone = (tk: Tk): TaskTone =>
  tk.cleanupPending || tk.pendingWorkspaceApply || hasUndeliveredResult(tk) ? "ask" : isRec(tk) ? "run"
  : tk.status === "failed" ? "fail" : needAttn(tk) ? "ask" : isRetainedDraft(tk) ? "draft" : isWaitingExternalPermission(tk) ? "wait" : ticketTone(tk.status);
export const taskHasExpired = (tk: Tk, now: number, hrs: number | null) =>
  hrs !== null && isExpirable(tk) && !needAttn(tk) && (endedAt(tk) ?? Infinity) + hrs * 3_600_000 <= now;

export function taskRunningMs(tk: Timing, now: number) {
  const act = isRun(tk.status) && tk.startedRunningAt !== undefined;
  return tk.accumulatedRunningMs === undefined && !act ? undefined
    : Math.max(0, tk.accumulatedRunningMs ?? 0) + (act ? Math.max(0, now - tk.startedRunningAt!) : 0);
}
export function taskDurationLabel(tk: Timing, now: number) {
  const s = tk.status;
  const ms = s === "queued" ? now - (tk.queuedAt ?? tk.createdAt)
    : isWait(s) ? (tk.waiting ? now - tk.waiting.since : undefined)
    : taskRunningMs(tk, now);
  if (ms === undefined) return;
  const m = Math.floor(Math.max(0, ms) / 60_000);
  if (m < 1) return t("不到 1 分钟", "Less than a minute");
  const min = t(" 分钟", " min");
  return m < 60 ? `${m}${min}` : `${Math.floor(m / 60)}${t(" 小时", " hr")}${m % 60 ? ` ${m % 60}${min}` : ""}`;
}
export function taskCardDurationLabel(tk: Timing, now: number) {
  const el = taskDurationLabel(tk, now);
  if (el === undefined) return;
  if (tk.status === "queued") return t("排队 ", "Queued ") + el;
  if (isWait(tk.status)) return t("等待 ", "Waited ") + el;
  return t("耗时 ", "Duration ") + el;
}
const pad2 = (n: number) => String(n).padStart(2, "0");
export interface TaskEndedTimeInfo {
  label: string; prefix: string; timeText: string; title: string; dateTime: string;
}
export function formatTaskEndedAt(tk: StatusTk, now: number): TaskEndedTimeInfo | undefined {
  const ts = endedAt(tk);
  if (!isNum(ts) || ts <= 0) return;
  const d = new Date(ts), ref = new Date(now);
  if (!Number.isFinite(d.getTime())) return;
  const y = d.getFullYear(), md = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`, hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const sameDay = y === ref.getFullYear() && d.getMonth() === ref.getMonth() && d.getDate() === ref.getDate();
  const timeText = sameDay ? hm : `${y === ref.getFullYear() ? "" : `${y}-`}${md} ${hm}`;
  const off = -d.getTimezoneOffset();
  const zone = `UTC${off < 0 ? "-" : "+"}${pad2(Math.floor(Math.abs(off) / 60))}:${pad2(Math.abs(off) % 60)}`;
  const prefix = isRetainedDraft(tk) ? t("暂存", "Staged") : tk.status === "ready" ? t("完成", "Done") : t("结束", "Ended");
  return {
    prefix, timeText, label: `${prefix} ${timeText}`,
    title: `${prefix} ${y}-${md} ${hm}:${pad2(d.getSeconds())} ${zone}`,
    dateTime: d.toISOString(),
  };
}
export function taskTimeLabel(tk: Timing, now: number) {
  const el = taskDurationLabel(tk, now);
  if (tk.status === "queued") return t("已排队 ", "Queued for ") + el!;
  if (isWait(tk.status)) return el ? t("已等待 ", "Waiting for ") + el : t("等待中", "Waiting");
  const act = isRun(tk.status);
  return el === undefined ? (act ? t("运行中", "Running") : t("用时未记录", "Duration not recorded"))
    : (act ? t("已运行 ", "Running for ") : t("用时 ", "Took ")) + el;
}

export const taskSummary = (tk: Tk) => previewText(tk.userSummary?.trim() || tk.title);

export function taskComposerState(card?: Tk) {
  const handoff = card?.handoff;
  if (!handoff) return {};
  if (handoff.stage === "verifying" || handoff.stage === "stopping") {
    return { placeholder: handoffLabel(handoff), isSendDisabled: true };
  }
  if (handoff.actions.includes("steer")) return { placeholder: t("追加要求或追问进度…", "Add instructions or ask for progress…") };
  if (handoff.stage !== "stopped" && !handoff.actions.includes("answer")) {
    return { placeholder: handoffLabel(handoff), isSendDisabled: true };
  }
  return {};
}
export const taskRank = (tk: Tk) =>
  needAttn(tk) ? 0 : isRec(tk) || isRun(tk.status) ? 1 : tk.status === "queued" ? 2 : tk.status === "waiting" ? 3 : 4;

function collectSuperseded(all: readonly Tk[], roots: readonly Tk[], skipClosed: boolean, out = new Set<string>()) {
  const byId = new Map(all.map((tk) => [tk.id, tk]));
  for (const r of roots) {
    const seen = new Set([r.id]);
    for (const q = [...(r.supersedes ?? [])]; q.length;) {
      const id = q.pop()!;
      const a = !seen.has(id) ? byId.get(id) : undefined;
      seen.add(id);
      if (!a || (skipClosed && a.status === "closed") || norm(r.originTopicId) !== norm(a.originTopicId) || r.projectId !== a.projectId) continue;
      if (a.status === "failed") out.add(a.id);
      if (a.supersedes) q.push(...a.supersedes);
    }
  }
  return out;
}
export const expandClearAllTicketIds = (all: readonly Tk[], vis: readonly Tk[]) =>
  [...collectSuperseded(all, vis, true, new Set(vis.map((tk) => tk.id)))];
export function groupVisibleTaskCards(vis: readonly Tk[], topicId: string) {
  const cur = (tk: Tk) => norm(tk.originTopicId) === norm(topicId);
  return { current: vis.filter(cur), other: vis.filter((tk) => !cur(tk)) };
}
export function buildTopicTitleMap(topics?: readonly P.TopicSummary[], mainTitle?: string) {
  const main = mainTitle?.trim();
  if (!topics && !main) return;
  const map = new Map<string, string>(main ? [["root", main]] : []);
  for (const tp of topics ?? []) {
    const lbl = tp.deletedAt === undefined ? ((tp.master || tp.id === "root" ? main : undefined) || tp.title.trim()) : "";
    if (!lbl) continue;
    map.set(tp.id, lbl);
    if (tp.master && !map.has("root")) map.set("root", lbl);
  }
  return map;
}
export function visibleTaskCards(tks: readonly Tk[], now: number, hrs: number | null, keep: IdSet = new Set()) {
  const sup = collectSuperseded(tks, tks.filter((tk) => !isClosed(tk.status)), false);
  return tks
    .filter((tk) => tk.status !== "closed" && (keep.has(tk.id) || (!sup.has(tk.id) && !taskHasExpired(tk, now, hrs))))
    .sort((a, b) => taskRank(a) - taskRank(b)
      || (isExpirable(a) && isExpirable(b) ? (endedAt(b) ?? b.createdAt) - (endedAt(a) ?? a.createdAt) : b.createdAt - a.createdAt)
      || a.id.localeCompare(b.id));
}
export const scopeTickets = (tks: readonly Tk[], scope: "topic" | "project" | "all", topicId: string, projId?: string) =>
  scope === "all" ? [...tks]
  : scope === "project" && projId ? tks.filter((tk) => tk.projectId === projId)
  : tks.filter((tk) => norm(tk.originTopicId) === norm(topicId));
export function reconcileTaskRows(prev: readonly TaskRow[], want: readonly Tk[], fresh: IdSet) {
  const ids = new Set(want.map((tk) => tk.id));
  const map = new Map(prev.map((r) => [r.ticket.id, r]));
  const rows: TaskRow[] = want.map((ticket) => ({ ticket, present: true, enter: map.get(ticket.id)?.enter ?? fresh.has(ticket.id) }));
  prev.forEach((row, i) => {
    if (ids.has(row.ticket.id)) return;
    const next = prev.slice(i + 1).find((n) => ids.has(n.ticket.id));
    rows.splice(next ? rows.findIndex((n) => n.ticket.id === next.ticket.id) : rows.length, 0, { ...row, present: false });
  });
  return rows;
}
