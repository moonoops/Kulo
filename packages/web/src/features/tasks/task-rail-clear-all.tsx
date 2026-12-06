import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, Spinner, Tooltip } from "@heroui/react";
import type { TicketCardView, TopicSummary } from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { buildTopicTitleMap, expandClearAllTicketIds, groupVisibleTaskCards, isTaskUnfinished, visibleTaskCards } from "./task-model";
import { useTaskClock } from "./use-task-clock";

export type ArchiveAllTicketsHandler = (ticketIds: readonly string[]) => Promise<void> | void;
export type ArchiveSingleTicketHandler = (ticketId: string) => Promise<void> | void;

export async function archiveTicketsBatch(ticketIds: readonly string[], archiveTicket: ArchiveSingleTicketHandler, fallbackError: string): Promise<void> {
  const uniqueIds = Array.from(new Set(ticketIds));
  if (!uniqueIds.length) return;
  const results = await Promise.allSettled(uniqueIds.map((id) => archiveTicket(id)));
  const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failed) throw failed.reason instanceof Error ? failed.reason : new Error(fallbackError);
}

export function buildClearAllDescription(tickets: readonly TicketCardView[], t: (zh: string, en: string) => string, activeTopicId?: string): string {
  const grouped = activeTopicId !== undefined ? groupVisibleTaskCards(tickets, activeTopicId) : undefined;
  const active = tickets.filter(isTaskUnfinished).length;
  const merge = tickets.filter((tk) => tk.status === "ready" && tk.pendingWorkspaceApply).length;
  const parts = [
    grouped && grouped.other.length > 0 && t(`含当前话题 ${grouped.current.length} 张、其他话题 ${grouped.other.length} 张`, `including ${grouped.current.length} in current topic and ${grouped.other.length} in other topics`),
    active > 0 && t(`${active} 项进行中任务将被停止`, `${active} active task${active === 1 ? "" : "s"} will be stopped`),
    merge > 0 && t(`${merge} 项未合入改动将被丢弃`, `${merge} unmerged staged change${merge === 1 ? "" : "s"} will be discarded`),
  ].filter(Boolean);
  return parts.length > 0
    ? t(`将删除右侧全部 ${tickets.length} 张任务卡片（${parts.join("，")}）。`, `Delete all ${tickets.length} task cards (${parts.join(", ")}).`)
    : t(`将删除右侧全部 ${tickets.length} 张任务卡片。`, `Delete all ${tickets.length} task cards.`);
}

export interface TaskRailClearAllActionProps {
  tickets: readonly TicketCardView[]; activeTopicId?: string; completedTaskDisplayHours?: 1 | 3 | 6 | null;
  projectedTicketId?: string; canQueueActions?: boolean; clearingAll?: boolean;
  onClearingAllChange?: (clearing: boolean) => void; onArchiveAll?: ArchiveAllTicketsHandler;
  onCleared?: () => void; onError?: (message: string | null) => void;
}

export function TaskRailClearAllAction(p: TaskRailClearAllActionProps) {
  const { t } = useI18n();
  const canQueue = p.canQueueActions ?? true;
  const hours = p.completedTaskDisplayHours === undefined ? 3 : p.completedTaskDisplayHours;
  const now = useTaskClock();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [localClearing, setLocalClearing] = useState(false);
  const clearingAll = p.clearingAll ?? localClearing;
  const setClearingAll = p.onClearingAllChange ?? setLocalClearing;
  const protectedIds = useMemo(() => (p.projectedTicketId ? new Set([p.projectedTicketId]) : new Set<string>()), [p.projectedTicketId]);
  const visible = useMemo(() => visibleTaskCards(p.tickets, now, hours, protectedIds), [p.tickets, now, hours, protectedIds]);

  useEffect(() => {
    if (visible.length === 0 && !clearingAll) {
      setConfirmOpen(false);
      p.onError?.(null);
    }
  }, [visible.length, clearingAll, p.onError]);

  if (!p.onArchiveAll || visible.length === 0) return null;

  const handleConfirm = () => {
    if (!p.onArchiveAll || !canQueue || clearingAll || visible.length === 0) return;
    const ids = expandClearAllTicketIds(p.tickets, visible);
    setConfirmOpen(false);
    p.onError?.(null);
    setClearingAll(true);
    void Promise.resolve(p.onArchiveAll(ids))
      .then(() => p.onCleared?.())
      .catch((err: unknown) => p.onError?.(err instanceof Error ? err.message : t("清空任务失败，请重试。", "Failed to delete all tasks. Try again.")))
      .finally(() => setClearingAll(false));
  };

  return (
    <>
      <Tooltip delay={350}>
        <Button type="button" size="sm" isIconOnly variant="ghost" className="kulo-window-control" aria-label={t("一键全删所有任务卡片", "Delete all task cards")} isDisabled={!canQueue || clearingAll} isPending={clearingAll} onPress={() => setConfirmOpen(true)}>
          {clearingAll ? <Spinner size="sm" color="current" /> : <KuloIcon name="delete" size={18} />}
        </Button>
        <Tooltip.Content placement="bottom">{t(`一键全删 (${visible.length})`, `Delete all (${visible.length})`)}</Tooltip.Content>
      </Tooltip>
      <ConfirmDialog
        open={confirmOpen} title={t("清空全部任务卡片？", "Delete all task cards?")}
        description={buildClearAllDescription(visible, t, p.activeTopicId)} confirmLabel={t("全部删除", "Delete all")}
        status="danger" isPending={clearingAll} isConfirmDisabled={!canQueue || clearingAll || visible.length === 0}
        onCancel={() => setConfirmOpen(false)} onConfirm={handleConfirm}
      />
    </>
  );
}

export function useTaskRailClearAllHost(p: Pick<TaskRailClearAllActionProps, "tickets" | "activeTopicId" | "completedTaskDisplayHours" | "projectedTicketId" | "canQueueActions" | "onArchiveAll"> & {
  topics?: readonly TopicSummary[]; mainChatTitle?: string; onArchiveTicket?: ArchiveSingleTicketHandler;
}) {
  const { t } = useI18n();
  const [clearingAll, setClearingAll] = useState(false);
  const [clearAllError, setClearAllError] = useState<string | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const topicTitles = useMemo(() => buildTopicTitleMap(p.topics, p.mainChatTitle), [p.topics, p.mainChatTitle]);
  const clearError = useCallback(() => setClearAllError(null), []);
  const handleCleared = useCallback(() => {
    requestAnimationFrame(() => scrollContainerRef.current?.focus({ preventScroll: true }));
  }, []);
  const archiveAll = useMemo<ArchiveAllTicketsHandler | undefined>(() => {
    if (p.onArchiveAll) return p.onArchiveAll;
    if (!p.onArchiveTicket) return undefined;
    return (ids) => archiveTicketsBatch(ids, p.onArchiveTicket!, t("部分任务删除失败，请重试。", "Some tasks could not be deleted. Try again."));
  }, [p.onArchiveAll, p.onArchiveTicket, t]);

  return {
    headerAction: (
      <TaskRailClearAllAction
        tickets={p.tickets} activeTopicId={p.activeTopicId} completedTaskDisplayHours={p.completedTaskDisplayHours}
        projectedTicketId={p.projectedTicketId} canQueueActions={p.canQueueActions} clearingAll={clearingAll}
        onClearingAllChange={setClearingAll} onArchiveAll={archiveAll} onCleared={handleCleared} onError={setClearAllError}
      />
    ),
    railProps: {
      ...(p.activeTopicId !== undefined ? { activeTopicId: p.activeTopicId } : {}),
      ...(topicTitles ? { topicTitles } : {}),
      clearingAll, clearAllError, onClearAllError: clearError, scrollContainerRef,
    },
  };
}
export type TaskRailClearAllHostResult = ReturnType<typeof useTaskRailClearAllHost>;
