import { useRef, useState, type ReactNode } from "react";
import { Spinner, Table } from "@heroui/react";
import type { TicketCardView } from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { SettingsTable } from "../../components/ui-primitives";
import { translate as t, useI18n } from "../../kulo-i18n";
import { formatRedactedError } from "../../lib/async-hooks";
import { ListStatusBanners } from "./archived-conversations-module";
import { actionBtn, bindMapRef, cellCls, focusLater, statusChip, TableCols } from "./settings-shared-utils";

export interface ScheduledTaskActions {
  canQueue: boolean; stop: (ticketId: string) => Promise<void>; delete: (ticketId: string) => Promise<void>;
}
const FREQ_UNITS = [[604800, "周", "每周", "week"], [86400, "天", "每天", "day"], [3600, "小时", "每小时", "hour"], [60, "分钟", "每分钟", "minute"], [1, "秒", "每秒", "second"]] as const;
const STATUS_TEXT: Record<string, readonly [string, string]> = {
  "w:time": ["待执行", "Scheduled"], "w:env": ["等待设备", "Waiting for device"], "w:user": ["待确认", "Awaiting confirmation"],
  "w:coordinator": ["主脑研判中", "Coordinating"], "w:external": ["等待结果", "Waiting for result"],
  "w:connection": ["等待授权", "Waiting for access"], "w:project": ["等待目录可用", "Waiting for folder access"], "w:quota": ["额度暂停", "Quota paused"],
  queued: ["排队中", "Queued"], running: ["执行中", "Running"], pausing: ["正在暂停", "Pausing"], blocked: ["待确认", "Awaiting confirmation"],
  ready: ["已完成", "Completed"], failed: ["执行失败", "Failed"], stopped: ["已停止", "Stopped"], closed: ["已结束", "Closed"],
};
const td = (k: string, c: ReactNode) => <Table.Cell className={cellCls(k)}>{c}</Table.Cell>;

export function scheduledTaskFrequency(seconds?: number): string {
  if (seconds === undefined) return t("单次", "Once");
  for (const [unit, label, single, en] of FREQ_UNITS) {
    if (seconds % unit === 0) {
      const n = seconds / unit;
      return t(n === 1 ? single : `每 ${n} ${label}`, n === 1 ? `Every ${en}` : `Every ${n} ${en}s`);
    }
  }
  return t(`每 ${seconds} 秒`, `Every ${seconds} seconds`);
}
export function scheduledTaskStatus(task: TicketCardView): string {
  const pair = STATUS_TEXT[task.status === "waiting" ? `w:${task.waiting?.reason ?? ""}` : task.status];
  return pair ? t(pair[0], pair[1]) : t("等待中", "Waiting");
}

export function ScheduledTasksModule({ tickets, loaded, connected, loadError, onRefresh, actions }: {
  tickets: TicketCardView[]; loaded: boolean; connected: boolean;
  loadError?: string | null; onRefresh?: () => Promise<void> | void; actions?: ScheduledTaskActions;
}) {
  const { locale } = useI18n();
  const timeFmt = new Intl.DateTimeFormat(locale, {
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false, timeZoneName: "short",
  });
  const tasks = tickets.filter((x) => x.schedule && x.schedule.deletedAt === undefined).sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
  const [confirmState, setConfirmState] = useState<{ task: TicketCardView; action: "stop" | "delete" } | null>(null);
  const [pending, setPending] = useState<Partial<Record<string, "stop" | "delete">>>({});
  const [error, setError] = useState<string | null>(null);
  const flights = useRef(new Set<string>());
  const listRef = useRef<HTMLElement>(null);
  const btns = useRef(new Map<string, HTMLButtonElement>());

  const focusBtn = (id?: string, action: "stop" | "delete" = "delete") => focusLater(() => {
    const btn = id ? btns.current.get(`${action}:${id}`) : undefined;
    (btn && !btn.disabled ? btn : listRef.current)?.focus();
  });
  const confirm = async () => {
    if (!confirmState || !actions?.canQueue || flights.current.has(confirmState.task.id)) return;
    const { task, action } = confirmState;
    flights.current.add(task.id);
    setPending((cur) => ({ ...cur, [task.id]: action }));
    setConfirmState(null);
    setError(null);
    focusBtn(task.id, action);
    try {
      await actions[action](task.id);
      if (listRef.current && document.activeElement === listRef.current) focusBtn(action === "stop" ? task.id : tasks.find((i) => i.id !== task.id)?.id, action);
    } catch (c) {
      setError(formatRedactedError(c, t("操作未完成，请重试。", "Operation failed. Try again.")));
    } finally {
      flights.current.delete(task.id);
      setPending(({ [task.id]: _, ...rest }) => rest);
    }
  };
  const renderTask = (task: TicketCardView) => {
    const sch = task.schedule!;
    const at = sch.nextRunAt ?? (sch.repeatEverySeconds === undefined ? sch.executeAt : null);
    const canStop = !["ready", "stopped", "closed"].includes(task.status);
    const color = task.status === "failed" ? "danger" : task.status === "ready" ? "success" : task.status === "running" ? "accent" : "default";
    const rowBtn = (action: "stop" | "delete", zh: string, en: string, extraDis = false) => actionBtn(
      <>{pending[task.id] === action && <Spinner size="sm" color="current" />}{t(zh, en)}</>,
      () => {
        setError(null);
        setConfirmState({ task, action });
      },
      {
        btnRef: bindMapRef(btns, `${action}:${task.id}`), ariaLabel: t(`${zh}「${task.title}」`, `${en} “${task.title}”`),
        isDisabled: !actions?.canQueue || Boolean(pending[task.id]) || extraDis, isPending: pending[task.id] === action,
      },
    );
    return (
      <Table.Row key={task.id} id={task.id} textValue={task.title}>
        {td("primary", <div className="kulo-settings-table-stack">
          <span className="kulo-item-title">{task.title}</span>
          {task.userSummary && <span className="kulo-item-description whitespace-pre-wrap">{task.userSummary}</span>}
        </div>)}
        {td("meta", <div className="flex flex-col gap-1">
          {at === null ? <span>—</span> : <time dateTime={new Date(at).toISOString()}>{timeFmt.format(at)}</time>}
          <span className="kulo-item-description">{scheduledTaskFrequency(sch.repeatEverySeconds)}</span>
        </div>)}
        {td("meta", statusChip(scheduledTaskStatus(task), color))}
        {td("actions", <div className="kulo-settings-table-action-group">{rowBtn("stop", "停止", "Stop", !canStop)}{rowBtn("delete", "删除", "Delete")}</div>)}
      </Table.Row>
    );
  };
  const isStop = confirmState?.action === "stop";
  const cols = [
    ["task", t("任务", "Task"), "primary", true], ["time", t("执行时间", "Run time"), "meta"],
    ["status", t("状态", "Status"), "meta"], ["actions", t("操作", "Actions"), "actions"],
  ] as const;

  return (
    <section ref={listRef} tabIndex={-1} className="flex min-w-0 flex-col gap-4" aria-label={t("定时任务", "Scheduled tasks")}>
      <ListStatusBanners connected={connected} loaded={loaded} loadError={loadError} onRefresh={onRefresh} />
      {loaded && (
        <SettingsTable
          ariaLabel={t("定时任务列表", "Scheduled task list")}
          emptyState={<div className="kulo-table-empty-state">{t("暂无定时任务", "No scheduled tasks")}</div>} columns={<TableCols cols={cols} />}
        >
          {tasks.map(renderTask)}
        </SettingsTable>
      )}
      {error && <p role="alert" className="break-words text-sm text-danger">{error}</p>}
      {confirmState && (
        <ConfirmDialog
          open confirmLabel={isStop ? t("停止", "Stop") : t("删除", "Delete")}
          title={t(`${isStop ? "停止" : "删除"}「${confirmState.task.title}」？`, `${isStop ? "Stop" : "Delete"} “${confirmState.task.title}”?`)}
          description={isStop ? t("将停止当前执行及后续定时。", "Current and future runs will stop.") : t("将停止任务并从定时任务列表移除。", "The task will stop and be removed.")}
          isConfirmDisabled={!actions?.canQueue || flights.current.has(confirmState.task.id)}
          onConfirm={() => void confirm()}
          onCancel={() => {
            focusBtn(confirmState.task.id, confirmState.action);
            setConfirmState(null);
            setError(null);
          }}
        />
      )}
    </section>
  );
}
