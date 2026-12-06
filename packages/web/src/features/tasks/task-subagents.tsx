import { Chip, Spinner } from "@heroui/react";
import type { SubagentCardView } from "@kulo/protocol";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { TaskFold } from "./task-timeline";

type Color = "accent" | "success" | "danger" | "default";
type Icon = "check-circle" | "error" | "schedule";
const MUTED = "text-xs text-muted";
const CHIPS: Record<SubagentCardView["state"], [Color, string, string, Icon?]> = {
  running: ["accent", "运行中", "Running"], queued: ["default", "排队中", "Queued", "schedule"],
  waiting: ["default", "等待中", "Waiting", "schedule"], ready: ["success", "已完成", "Done", "check-circle"],
  failed: ["danger", "异常", "Failed", "error"], stopped: ["default", "已停止", "Stopped", "schedule"],
};
const chip = (color: Color, label: string, icon?: Icon, aria?: string) => (
  <Chip size="sm" variant="soft" color={color} className="inline-flex shrink-0 items-center gap-1.5 font-medium">
    {icon ? <KuloIcon size={14} filled name={icon} /> : <Spinner size="sm" color="current" aria-label={aria ?? label} className="h-3.5 w-3.5" />}
    <span>{label}</span>
  </Chip>
);

export function TaskSubagents({ subagents: subs }: { subagents?: readonly SubagentCardView[] }) {
  const { t } = useI18n();
  if (!subs?.length) return null;
  const run = subs.filter((s) => s.state === "running").length;
  const rows = subs.map((s) => {
    const [color, zh, en, icon] = CHIPS[s.state];
    const meta = [s.roleLabel || s.role, s.readOnly ? t("只读", "Read-only") : t("可写", "Writable"), s.runs > 1 && `×${s.runs}`].filter(Boolean).join(" · ");
    return (
      <div key={s.id} className="flex min-w-0 flex-col gap-1 px-4 py-3" role="listitem">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-1">
            <span className="break-words text-sm font-medium text-foreground">{s.name}</span>
            <span className={`break-words ${MUTED}`}>{meta}</span>
          </div>
          {chip(color, t(zh, en), icon)}
        </div>
        {s.lastSummary && (
          <TaskFold cls="min-w-0" tCls="kulo-task-event-trigger min-h-8 py-1" bCls="py-1" trigger={<span className={`min-w-0 truncate ${MUTED}`}>{s.lastSummary}</span>}>
            <p className={`whitespace-pre-wrap break-words ${MUTED}`}>{s.lastSummary}</p>
          </TaskFold>
        )}
      </div>
    );
  });
  const hdr = <span className="inline-flex min-w-0 flex-wrap items-center gap-2"><span>{t("协作队友", "Teammates")} ({subs.length})</span>{run > 0 && chip("accent", t(`${run} 运行中`, `${run} active`), undefined, t("队友运行中", "Teammates running"))}</span>;
  return (
    <TaskFold level={2} open={run > 0} cls="kulo-task-detail-disclosure" tCls="kulo-task-detail-trigger" bCls="pt-1 pb-4" trigger={hdr}>
      <div className="kulo-list-surface flex min-w-0 flex-col divide-y divide-separator overflow-hidden" role="list" aria-label={t("协作队友列表", "Teammates list")}>{rows}</div>
    </TaskFold>
  );
}
