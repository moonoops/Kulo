import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { TicketCardView as Tk, TopicSummary } from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { useI18n } from "../../kulo-i18n";
import { TipIconButton } from "./task-failure-actions";
import * as M from "./task-model";
import { useTaskClock } from "./use-task-clock";

type IdsFn = (ids: readonly string[]) => Promise<void> | void;
type IdFn = (id: string) => Promise<void> | void;
type HostProps = {
  tickets: readonly Tk[]; activeTopicId?: string; completedTaskDisplayHours?: 1 | 3 | 6 | null;
  projectedTicketId?: string; canQueueActions?: boolean; onArchiveAll?: IdsFn;
};
type ClearProps = HostProps & { clearingAll?: boolean; onClearingAllChange?: (c: boolean) => void; onCleared?: () => void; onError?: (m: string | null) => void };

export async function archiveTicketsBatch(ids: readonly string[], archive: IdFn, fallback: string) {
  const uniq = [...new Set(ids)];
  if (!uniq.length) return;
  const failed = (await Promise.allSettled(uniq.map((id) => archive(id)))).find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failed) throw failed.reason instanceof Error ? failed.reason : new Error(fallback);
}

export function buildClearAllDescription(tks: readonly Tk[], t: (zh: string, en: string) => string, topicId?: string) {
  const g = topicId !== undefined ? M.groupVisibleTaskCards(tks, topicId) : undefined;
  const act = tks.filter(M.isTaskUnfinished).length;
  const mrg = tks.filter(M.isPendingMerge).length;
  const parts = [
    g && g.other.length > 0 && t(`含当前话题 ${g.current.length} 张、其他话题 ${g.other.length} 张`, `including ${g.current.length} in current topic and ${g.other.length} in other topics`),
    act > 0 && t(`${act} 项进行中任务将被停止`, `${act} active task${act === 1 ? "" : "s"} will be stopped`),
    mrg > 0 && t(`${mrg} 项未合入改动将被丢弃`, `${mrg} unmerged staged change${mrg === 1 ? "" : "s"} will be discarded`),
  ].filter(Boolean);
  return parts.length > 0
    ? t(`将删除右侧全部 ${tks.length} 张任务卡片（${parts.join("，")}）。`, `Delete all ${tks.length} task cards (${parts.join(", ")}).`)
    : t(`将删除右侧全部 ${tks.length} 张任务卡片。`, `Delete all ${tks.length} task cards.`);
}

export function TaskRailClearAllAction(p: ClearProps) {
  const { t } = useI18n();
  const { canQueueActions: canQ = true, completedTaskDisplayHours: rawHrs, onArchiveAll: arch } = p;
  const hrs = rawHrs === undefined ? 3 : rawHrs;
  const now = useTaskClock();
  const [open, setOpen] = useState(false);
  const [locClr, setLocClr] = useState(false);
  const clr = p.clearingAll ?? locClr;
  const setClr = p.onClearingAllChange ?? setLocClr;
  const vis = useMemo(() => M.visibleTaskCards(p.tickets, now, hrs, M.idSet([p.projectedTicketId])), [p.tickets, now, hrs, p.projectedTicketId]);
  useEffect(() => {
    if (vis.length || clr) return;
    setOpen(false);
    p.onError?.(null);
  }, [vis.length, clr, p.onError]);
  if (!arch || !vis.length) return null;

  const confirm = () => {
    if (!canQ || clr || !vis.length) return;
    setOpen(false);
    setClr(true);
    void M.runGuarded(async () => {
      await arch(M.expandClearAllTicketIds(p.tickets, vis));
      p.onCleared?.();
    }, (m) => p.onError?.(m), t("清空任务失败，请重试。", "Failed to delete all tasks. Try again."), () => setClr(false));
  };
  return (
    <>
      <TipIconButton cls="kulo-window-control" icon="delete" size={18} pos="bottom" dis={!canQ || clr} pend={clr}
        label={t("一键全删所有任务卡片", "Delete all task cards")} tip={t(`一键全删 (${vis.length})`, `Delete all (${vis.length})`)} onPress={() => setOpen(true)} />
      <ConfirmDialog open={open} title={t("清空全部任务卡片？", "Delete all task cards?")} description={buildClearAllDescription(vis, t, p.activeTopicId)}
        confirmLabel={t("全部删除", "Delete all")} status="danger" isPending={clr} isConfirmDisabled={!canQ || clr || !vis.length}
        onCancel={() => setOpen(false)} onConfirm={confirm} />
    </>
  );
}

export function useTaskRailClearAllHost({ topics, mainChatTitle, onArchiveTicket, ...props }: HostProps & {
  topics?: readonly TopicSummary[]; mainChatTitle?: string; onArchiveTicket?: IdFn;
}) {
  const { t } = useI18n();
  const [clearingAll, setClearingAll] = useState(false);
  const [clearAllError, setClearAllError] = useState<string | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const topicTitles = useMemo(() => M.buildTopicTitleMap(topics, mainChatTitle), [topics, mainChatTitle]);
  const onClearAllError = useCallback(() => setClearAllError(null), []);
  const onCleared = useCallback(() => void M.focusLater(() => scrollContainerRef.current), []);
  const onArchiveAll = useMemo(
    () => props.onArchiveAll ?? (onArchiveTicket ? (ids: readonly string[]) => archiveTicketsBatch(ids, onArchiveTicket, t("部分任务删除失败，请重试。", "Some tasks could not be deleted. Try again.")) : undefined),
    [props.onArchiveAll, onArchiveTicket, t],
  );
  return {
    headerAction: <TaskRailClearAllAction {...props} clearingAll={clearingAll} onClearingAllChange={setClearingAll} onArchiveAll={onArchiveAll} onCleared={onCleared} onError={setClearAllError} />,
    railProps: { ...(props.activeTopicId !== undefined && { activeTopicId: props.activeTopicId }), ...(topicTitles && { topicTitles }), clearingAll, clearAllError, onClearAllError, scrollContainerRef },
  };
}
