import { useState } from "react";
import { Button, Card, Chip, Spinner } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { previewText } from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { getLanguage, translate, useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { TaskFailureActions, TaskQuotaActions, TipIconButton, type ResumeModelScope,
  type TicketAction, type TicketResumeOverrideAction } from "./quota-resume-popover";
import * as M from "./task-model";
import "./task-rail.css";

type Tk = P.TicketCardView;
export type TaskMessageProps = ResumeModelScope & {
  connected?: boolean; canQueueActions?: boolean;
  onProject: (id: string, title?: string) => void;
  onRetry?: TicketAction; onIgnore?: TicketAction; onArchive?: TicketAction; onStop?: TicketAction;
  onResumeOverride?: TicketResumeOverrideAction;
};

export function ConversationTaskMessage(p: TaskMessageProps & { ticket: Tk; now: number }) {
  const { ticket: tk, now, canQueueActions = p.connected ?? true } = p;
  const { id, resultReview } = tk;
  const { t } = useI18n();
  type Choice = "stop" | "archive" | "discard";
  const [choice, setChoice] = useState<{ action: Choice; at: number }>();
  const dialog = choice?.at === tk.updatedAt ? choice.action : undefined;
  const setDialog = (action?: Choice) => setChoice(action && { action, at: tk.updatedAt });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const title = resultReview ? M.taskReviewTitle(resultReview) : previewText(tk.title);
  const tone = M.taskRailTone(tk);
  const waiting = M.isWaitingUser(tk);
  const stuck = M.isTicketRunHealthStuck(tk);
  const status = stuck ? t("需要处理", "Needs attention")
    : !tk.handoff && (waiting || M.isWaitingExternalPermissionUser(tk)) ? t("待确认", "Needs confirmation") : M.taskStatusLabel(tk);
  const summary = resultReview ? undefined : waiting ? tk.waiting?.detail || tk.latestReport?.question
    : M.isWaitingExternalPermissionUser(tk) ? tk.pendingExternalPermission?.title
    : stuck ? tk.runHealthStuck?.reason : tk.latestReport?.state === tk.status ? tk.latestReport.summary : undefined;
  const ended = M.formatTaskEndedAt(tk, now);
  const enabled = canQueueActions && !pending;
  const discard = M.hasUnmergedChanges(tk);
  const stop = dialog === "stop";
  const active = M.isTaskUnfinished(tk);
  const valid = stop ? !resultReview && (stuck || M.isTicketQuotaPaused(tk))
    : !resultReview && (discard ? dialog === "discard" : active && dialog === "archive");
  const run = (fn?: TicketAction) => {
    if (!enabled || !fn) return;
    setDialog(undefined);
    setPending(true);
    void M.runGuarded(async () => { await fn(id); }, setError, t("操作失败，请重试。", "Action failed. Please retry."), () => setPending(false));
  };
  const archive = () => {
    if (discard) setDialog("discard");
    else if (active) setDialog("archive");
    else run(p.onArchive);
  };
  return (
    <article className="kulo-message-target kulo-task-message" data-ticket-id={id} data-attention={M.taskNeedsAttention(tk) || stuck || undefined} aria-label={title}>
      <Card variant="secondary" className="kulo-task-message-card">
        <Card.Content className="flex min-w-0 flex-col gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <Button variant="ghost" className="kulo-task-card-button" aria-label={M.labelFor("查看任务详情：", "View details: ", title)}
              onPress={() => p.onProject(id, title)}>
              <span className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
                  <span className="line-clamp-2 min-w-0 text-sm font-semibold">{title}</span>
                  <span className="flex max-w-full flex-wrap items-baseline gap-x-2 text-xs font-normal text-muted">
                    <span className="kulo-task-status" data-tone={stuck ? "ask" : tone}>{status}</span>
                    {ended && <time className="kulo-task-ended-at" dateTime={ended.dateTime} title={ended.title}>{ended.timeText}</time>}
                  </span>
                </span>
                {summary && summary !== title && <span className="kulo-task-summary line-clamp-3 text-sm font-normal whitespace-pre-wrap">{previewText(summary)}</span>}
              </span>
              {(waiting || M.isWaitingExternalPermissionUser(tk) || resultReview?.state === "unread") &&
                <span className="shrink-0 text-xs text-muted">{t("查看详情", "View details")}</span>}
            </Button>
            {p.onArchive && (!resultReview || resultReview.state === "read") && (
              <TipIconButton icon="archive" cls="kulo-task-archive-button" tip={t("归档", "Archive")} label={M.labelFor("归档任务：", "Archive task: ", title)}
                dis={!enabled} pend={pending} onPress={archive} />
            )}
          </div>
          {!resultReview && tk.status === "failed" && p.onRetry && p.onIgnore &&
            <TaskFailureActions ticket={tk} canQueueActions={enabled} onRetry={p.onRetry} onIgnore={p.onIgnore} />}
          {!resultReview && p.onResumeOverride &&
            <TaskQuotaActions {...p} onResumeOverride={p.onResumeOverride} ticket={tk} canQueueActions={enabled}
              onStop={p.onStop && (() => setDialog("stop"))} />}
          {!resultReview && discard && p.onIgnore &&
            <Button size="sm" variant="tertiary" className="self-start" isDisabled={!enabled}
              aria-label={M.labelFor("丢弃并关闭任务：", "Discard and close task: ", title)} onPress={() => setDialog("discard")}>
              {t("丢弃并关闭", "Discard & close")}
            </Button>}
          {error && <p role="alert" className="text-sm text-danger">{error}</p>}
        </Card.Content>
      </Card>
      <ConfirmDialog open={!!dialog && valid} status="danger" isConfirmDisabled={!enabled || !valid} isPending={pending}
        title={stop ? t("停止当前任务？", "Stop current task?") : discard ? t("丢弃未合入改动并关闭？", "Discard unmerged changes and close?") : t("停止并归档此任务？", "Stop and archive this task?")}
        description={stop ? t(`停止「${title}」，并取消后续执行。`, `Stop “${title}” and cancel subsequent execution.`)
          : discard ? t(`关闭「${title}」将丢弃隔离副本中尚未合入的改动并释放目录写锁。`, `Closing “${title}” will discard unmerged changes and release the folder write lock.`)
          : t(`「${title}」仍在进行中，归档将先停止任务。`, `Archiving “${title}” will stop it first.`)}
        confirmLabel={stop ? t("停止任务", "Stop task") : discard ? t("丢弃并关闭", "Discard & close") : t("停止并归档", "Stop & archive")}
        onCancel={() => setDialog(undefined)} onConfirm={() => { if (valid) run(stop ? p.onStop : discard ? p.onIgnore ?? p.onArchive : p.onArchive); }} />
    </article>
  );
}

const TONE_COLOR: Record<M.TaskTone, "accent" | "warning" | "danger" | "success" | "default"> = { run: "accent", ask: "warning", fail: "danger", done: "success", wait: "default", draft: "default" };
const TONE_ICON = { ask: "help", fail: "error", done: "check-circle", wait: "schedule", draft: "edit" } as const;

export function relativeTime(ts: number): string {
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (sec < 30) return translate("刚刚", "Just now");
  const mins = Math.floor(sec / 60);
  if (mins < 60) return translate(`${mins} 分钟前`, `${mins} min ago`);
  const hrs = Math.floor(mins / 60);
  return hrs < 24 ? translate(`${hrs} 小时前`, `${hrs} hr ago`) : new Date(ts).toLocaleDateString(getLanguage(), { month: "numeric", day: "numeric" });
}

type TaskStatusProps = Pick<Tk, "status" | "handoff" | "waiting" | "cleanupPending" | "recovery" | "externalAgentKind" | "pendingWorkspaceApply" | "stagedDraft" | "pendingExternalPermission" | "resultDelivery" | "resultReview">;

export function TaskStatus(props: TaskStatusProps) {
  const { t } = useI18n();
  const { status, waiting, cleanupPending, recovery, pendingWorkspaceApply } = props;
  const recovering = M.taskIsRecovering({ status, recovery });
  const waitingUser = (status === "waiting" && (waiting?.reason === "user" || waiting?.reason === "quota")) || M.isWaitingExternalPermissionUser(props);
  const tone: M.TaskTone = cleanupPending || pendingWorkspaceApply || waitingUser || M.hasUndeliveredResult(props)
    ? "ask" : recovering ? "run" : M.isRetainedDraft(props) ? "draft" : M.isWaitingExternalPermission(props) ? "wait" : M.ticketTone(status);
  const runLabel = recovering ? t("正在恢复", "Recovering") : status === "pausing" ? t("正在暂停", "Pausing") : t("运行中", "Running");
  return (
    <Chip size="sm" variant="soft" color={TONE_COLOR[tone]} className="inline-flex shrink-0 items-center gap-1.5 font-medium">
      {tone === "run" ? <Spinner size="sm" color="current" aria-label={runLabel} className="h-3.5 w-3.5" /> : <KuloIcon size={14} filled name={TONE_ICON[tone]} />}
      <span>{M.taskStatusLabel(props)}</span>
    </Chip>
  );
}

export function TaskDispatchCard({ dispatch, liveTicket, onProject }: {
  dispatch: P.DispatchCardMeta; liveTicket?: Tk; onProject: (ticketId: string, title?: string) => void;
}) {
  const { t } = useI18n();
  const title = liveTicket?.resultReview ? M.taskReviewTitle(liveTicket.resultReview) : previewText(liveTicket?.title ?? dispatch.title);
  const summary = liveTicket?.resultReview ? undefined : previewText(liveTicket?.userSummary ?? dispatch.userSummary ?? "");
  return (
    <Card variant="secondary" className="kulo-dispatch-card">
      <Card.Content className="flex flex-row items-center gap-3">
        <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-accent-soft text-accent"><KuloIcon name="task-alt" filled size={20} /></span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-xs text-muted">{dispatch.actionLabel}</span>
          <strong className="truncate text-sm font-semibold text-foreground">{title}</strong>
          {summary && <span className="line-clamp-2 text-xs text-muted">{summary}</span>}
        </span>
        <span className="flex shrink-0 flex-col items-end gap-2">
          {liveTicket && <TaskStatus {...liveTicket} />}
          <Button size="sm" variant="secondary" onPress={() => onProject(dispatch.ticketId, title)} aria-label={t(`查看任务：${title}`, `View task: ${title}`)}>{t("查看", "View")}<KuloIcon name="chevron-right" size={16} /></Button>
        </span>
      </Card.Content>
    </Card>
  );
}
