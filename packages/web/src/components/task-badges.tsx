import { Button, Card, Chip, Spinner } from "@heroui/react";
import type { DispatchCardMeta, TicketCardView } from "@kulo/protocol";
import { KuloIcon } from "../kulo-icon";
import { getLanguage, translate, useI18n } from "../kulo-i18n";
import { taskIsRecovering, taskStatusLabel, ticketTone, type TaskTone } from "../features/tasks/task-model";

const TONE_COLOR: Record<TaskTone, "accent" | "warning" | "danger" | "success" | "default"> = { run: "accent", ask: "warning", fail: "danger", done: "success", wait: "default" };
const TONE_ICON = { ask: "help", fail: "error", done: "check-circle", wait: "schedule" } as const;

export function relativeTime(ts: number): string {
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (sec < 30) return translate("刚刚", "Just now");
  const mins = Math.floor(sec / 60);
  if (mins < 60) return translate(`${mins} 分钟前`, `${mins} min ago`);
  const hrs = Math.floor(mins / 60);
  return hrs < 24 ? translate(`${hrs} 小时前`, `${hrs} hr ago`) : new Date(ts).toLocaleDateString(getLanguage(), { month: "numeric", day: "numeric" });
}

type TaskStatusProps = Pick<TicketCardView, "status" | "waiting" | "cleanupPending" | "recovery" | "externalAgentKind" | "pendingWorkspaceApply">;

export function TaskStatus(props: TaskStatusProps) {
  const { t } = useI18n();
  const { status, waiting, cleanupPending, recovery, pendingWorkspaceApply } = props;
  const recovering = taskIsRecovering({ status, recovery });
  const waitingUser = status === "waiting" && (waiting?.reason === "user" || waiting?.reason === "quota");
  const tone: TaskTone = cleanupPending || pendingWorkspaceApply || waitingUser ? "ask" : recovering ? "run" : ticketTone(status);
  const runLabel = recovering ? t("正在恢复", "Recovering") : status === "pausing" ? t("正在暂停", "Pausing") : t("运行中", "Running");
  return (
    <Chip size="sm" variant="soft" color={TONE_COLOR[tone]} className="inline-flex shrink-0 items-center gap-1.5 font-medium">
      {tone === "run" ? <Spinner size="sm" color="current" aria-label={runLabel} className="h-3.5 w-3.5" /> : <KuloIcon size={14} filled name={TONE_ICON[tone]} />}
      <span>{taskStatusLabel(props)}</span>
    </Chip>
  );
}

export function TaskDispatchCard({ dispatch, liveTicket, onProject }: {
  dispatch: DispatchCardMeta; liveTicket?: TicketCardView; onProject: (ticketId: string, title?: string) => void;
}) {
  const { t } = useI18n();
  const title = liveTicket?.title ?? dispatch.title;
  const summary = liveTicket?.userSummary ?? dispatch.userSummary;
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
