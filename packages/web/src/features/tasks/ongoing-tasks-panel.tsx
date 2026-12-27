import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button, Disclosure, Spinner } from "@heroui/react";
import type { OngoingTask, OngoingTaskActionInput } from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { AppModal, FormField, StatusAlert } from "../../components/ui-primitives";
import { KuloApiError, QUIET_HOURS_CHANGED } from "../../kulo-api-rest";
import { translate as t, useI18n } from "../../kulo-i18n";
import { is409, useAbortableResource, useKeyedAction, usePolling } from "../../lib/async-hooks";
import { srSwitch } from "../settings/settings-shared-utils";
import {
  applyPlanAction, displayTime, localDateTime, planAction, planTrigger, readOngoingTasks, taskActionDescription, taskActionTitle, taskStatus, type TaskChoice,
} from "./ongoing-tasks";
import "./ongoing-tasks-panel.css";

type Choice = { id: string; version: string; action: TaskChoice };
type Choose = (row: OngoingTask, action: TaskChoice) => void;
const changedMessage = () => t("计划已变更，请核对最新安排后再操作。", "The plan changed. Review the new schedule and try again.");

export function OngoingTaskRow({ row, expanded, busy, onToggle, onChoose, onOpenOrigin }: {
  row: OngoingTask; expanded: boolean; busy: boolean; onToggle: () => void; onChoose: Choose; onOpenOrigin?: () => void;
}) {
  useI18n();
  const toggle = row.enabled ? "pause" : "resume";
  const ended = row.archived || row.status === "completed" || row.status === "cancelled" || row.status === "expired";
  const next = !ended && row.nextRunAt && row.enabled
    ? t("下次 ", "Next ") + displayTime(row.nextRunAt, row.timezone) : undefined;
  const status = row.status === "running" && !row.enabled ? t("执行中，后续已暂停", "Running, future runs paused") : taskStatus(row);
  // For one-off schedules the plan may have ended even when its last run failed.
  const summary = [
    row.status === "active" || (row.status === "completed" && row.lastOutcome) ? undefined : status,
    planTrigger(row), next, row.lastOutcome, row.quietWarning,
  ];
  const details = [
    [t("触发条件", "Trigger"), row.trigger], [t("时区", "Time zone"), row.timezone],
    [t("负责人", "Owner"), row.owner], [t("授权来源", "Authorization"), row.authorization.join("、") || t("无", "None")],
    [t("送达方式", "Delivery"), row.delivery], [t("暂停原因", "Paused because"), row.pauseReason],
    [t("最近执行", "Last run"), row.lastRunAt && displayTime(row.lastRunAt, row.timezone)],
    [t("最近结果", "Last result"), row.lastResult || (!row.lastOutcome && (row.lastRunAt ? t("暂无结果", "No result yet") : t("尚未执行", "No runs yet")))],
  ] as const;
  const buttons: TaskChoice[] = row.actions.filter((a) => a !== "pause" && a !== "resume");
  if (row.rescheduleTime && row.actions.includes("reschedule")) buttons.splice(buttons.indexOf("reschedule") + 1, 0, "changeTime");
  return (
    <li className="min-w-0">
      <Disclosure isExpanded={expanded} onExpandedChange={onToggle} className="flex min-w-0 flex-col">
        <div className="kulo-plan-row">
          <Disclosure.Heading level={3} className="min-w-0">
            <Disclosure.Trigger className="flex w-full min-w-0 cursor-pointer items-center gap-3 text-left">
              <span className="flex min-w-0 flex-1 flex-col gap-1 whitespace-normal">
                <strong className="kulo-item-title">{row.title}</strong>
                <span className="kulo-item-description tabular-nums">{[...new Set(summary.filter(Boolean))].join(" · ")}</span>
              </span>
              <Disclosure.Indicator className="shrink-0 text-muted" />
            </Disclosure.Trigger>
          </Disclosure.Heading>
          {!ended && srSwitch({ label: `${taskActionTitle(toggle)} · ${row.title}`, isSelected: row.enabled,
            isDisabled: busy || !row.actions.includes(toggle), onChange: () => onChoose(row, toggle) })}
        </div>
        <Disclosure.Content>
          {expanded && <Disclosure.Body className="kulo-list-editor flex min-w-0 flex-col gap-3">
            <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-2 text-sm">
              {details.map(([label, value]) => value ? (
                <div key={label} className="contents">
                  <dt className="text-muted">{label}</dt><dd className="whitespace-pre-wrap [overflow-wrap:anywhere]">{value}</dd>
                </div>
              ) : null)}
            </dl>
            {(buttons.length > 0 || onOpenOrigin) && <div className="flex flex-wrap items-center gap-2">
              {onOpenOrigin && <Button size="sm" variant="secondary" isDisabled={busy} onPress={onOpenOrigin}>{t("回到原会话", "Open original chat")}</Button>}
              {buttons.map((action) => (
                <Button key={action} size="sm" variant={action === "cancel" ? "danger-soft" : "secondary"}
                  isDisabled={busy} onPress={() => onChoose(row, action)}>{taskActionTitle(action)}</Button>
              ))}
            </div>}
          </Disclosure.Body>}
        </Disclosure.Content>
      </Disclosure>
    </li>
  );
}

function TaskEditDialog({ row, choice, busy, error, onCancel, onSubmit }: {
  row: OngoingTask; choice: TaskChoice; busy: boolean; error?: string; onCancel: () => void; onSubmit: (input: OngoingTaskActionInput) => void;
}) {
  const title = taskActionTitle(choice);
  const [initial] = useState(() => (choice === "reschedule" && row.nextRunAt ? localDateTime(row.nextRunAt) : ""));
  const [value, setValue] = useState(initial);
  const input = planAction(row, choice, value);
  const apply = () => {
    const action = planAction(row, choice, value);
    if (action) onSubmit(action);
  };
  const failure = error && <StatusAlert status="danger">{error}</StatusAlert>;
  if (choice !== "reschedule" && choice !== "changeTime") {
    const dangerous = choice === "cancel" || choice === "stop";
    return <ConfirmDialog open title={`${title} · ${row.title}`} confirmLabel={title} cancelLabel={t("返回", "Back")}
      description={<>{taskActionDescription(row, choice)}{failure}</>} status={dangerous ? "danger" : "default"}
      isKeyboardDismissDisabled={false} isPending={busy} isConfirmDisabled={!input} onCancel={onCancel} onConfirm={apply} />;
  }
  const once = choice === "reschedule";
  const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const zone = once ? localZone : row.timezone;
  const otherTime = input?.at && row.timezone && row.timezone !== localZone ? `${row.timezone} · ${displayTime(input.at, row.timezone)}` : undefined;
  return (
    <AppModal open title={title} onClose={onCancel} size="sm" busy={busy} isDirty={value !== initial} confirmDiscardWhenDirty
      footer={<Button variant="primary" isPending={busy} isDisabled={busy || !input || value === initial} onPress={apply}>{t("保存", "Save")}</Button>}>
      <div className="flex min-w-0 flex-col gap-4">
        <div className="text-sm [overflow-wrap:anywhere]">{row.title} · {row.trigger}</div>
        <FormField type={once ? "datetime-local" : "time"} label={[once ? t("本机时间", "Local date and time") : t("计划时间", "Scheduled time"), zone].filter(Boolean).join(" · ")}
          value={value} onChange={setValue} isDisabled={busy} description={otherTime}
          isInvalid={!!value && !input} errorMessage={value && !input ? t("请选择有效的未来时间", "Choose a valid future time") : undefined} />
        {failure}
      </div>
    </AppModal>
  );
}

export function OngoingTasksDialog({ title, legacy, onClose, origin, refreshSignal }: {
  title: string; refreshSignal?: object; legacy: ReactNode; onClose: () => void; origin: (id: string) => (() => void) | undefined;
}) {
  useI18n();
  const { data, setData, error, loading, reload } = useAbortableResource(readOngoingTasks, []);
  const [archived, setArchived] = useState(false);
  const [expanded, setExpanded] = useState<string>();
  const [choice, setChoice] = useState<Choice>();
  const [notice, setNotice] = useState<string>();
  const op = useKeyedAction();
  const busy = !!op.busy || loading;
  const list = data && data !== "legacy" && !error ? data : [];
  const selected = choice && list.find((row) => row.id === choice.id && row.version === choice.version);
  const rows = list.filter((row) => row.archived === archived);
  const lastSignal = useRef(refreshSignal);
  useEffect(() => { if (error) setData(null); }, [error, setData]);
  useEffect(() => {
    if (lastSignal.current === refreshSignal || busy || choice || error || data === "legacy") return;
    const timer = setTimeout(() => {
      if (op.lockRef.current || document.hidden) return;
      lastSignal.current = refreshSignal;
      void reload();
    }, 250);
    return () => clearTimeout(timer);
  }, [busy, choice, data, error, op.lockRef, refreshSignal, reload]);
  usePolling(() => !op.lockRef.current ? reload() : undefined, 10_000, {
    enabled: !busy && !choice && rows.some((row) => row.status === "running" || row.status === "stopping"),
  });

  useEffect(() => {
    if (busy || choice || data === "legacy") return;
    const refresh = () => { if (!document.hidden && !op.lockRef.current) void reload(); };
    window.addEventListener("focus", refresh);
    window.addEventListener(QUIET_HOURS_CHANGED, refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      window.removeEventListener(QUIET_HOURS_CHANGED, refresh);
    };
  }, [busy, choice, data, op.lockRef, reload]);

  const choose: Choose = (row, action) => {
    setNotice(undefined);
    op.setError(undefined);
    setChoice({ id: row.id, version: row.version, action });
  };
  const submit = (input: OngoingTaskActionInput) => {
    if (busy || !selected || input.id !== selected.id || input.version !== selected.version) return;
    void op.run(input.action, () => applyPlanAction(input), {
      onSuccess: (tasks) => {
        setData(tasks);
        setChoice(undefined);
        if (input.action === "archive" || input.action === "restore") setExpanded(undefined);
      },
      onError: (message, cause) => {
        if (cause instanceof KuloApiError && cause.code === "schedule_quiet_conflict") {
          op.setError(message);
          return;
        }
        if (is409(cause) || (cause instanceof KuloApiError && [401, 403, 404].includes(cause.status))) {
          setChoice(undefined);
          setData(null);
          setNotice(is409(cause) ? changedMessage() : t("无法操作，请检查计划和授权。", "Check plan access before trying again."));
          void reload();
        } else op.setError(message);
      },
    });
  };

  const useLegacy = data === "legacy" && !error;
  const header = !useLegacy && <>
    <Button size="sm" variant="ghost" isDisabled={busy} onPress={() => { setArchived(!archived); setExpanded(undefined); }}>
      {archived ? t("返回计划", "Back") : t("已归档", "Archived")}
    </Button>
    <Button size="sm" variant="ghost" isPending={loading} isDisabled={busy} onPress={() => { setNotice(undefined); void reload(); }}>{t("刷新", "Refresh")}</Button>
  </>;
  return (
    <AppModal open title={archived && !useLegacy ? t("已归档计划", "Archived plans") : title} onClose={onClose}
      size="lg" dialogClassName={useLegacy ? undefined : "kulo-plan-dialog"} bodyClassName="min-w-0" busy={!!op.busy} headerAction={header}>
      {useLegacy ? legacy : <section className="flex min-w-0 flex-col gap-3" aria-label={t("计划列表", "Plans list")}>
        {notice && <StatusAlert status="warning">{notice}</StatusAlert>}
        {error ? <StatusAlert status="danger">{error}</StatusAlert>
          : !data ? <Spinner size="sm" aria-label={t("正在读取计划", "Loading plans")} />
            : rows.length === 0 ? <p role="status" className="kulo-settings-empty">{archived ? t("暂无归档计划", "No archived plans") : t("暂无计划", "No plans yet")}</p>
              : <ul className="kulo-plan-list min-w-0">
                {rows.map((row) => <OngoingTaskRow key={row.id} row={row} expanded={expanded === row.id} busy={busy}
                  onOpenOrigin={expanded === row.id && row.topicId ? origin(row.topicId) : undefined}
                  onToggle={() => setExpanded(expanded === row.id ? undefined : row.id)} onChoose={choose} />)}
              </ul>}
        {selected && choice && <TaskEditDialog key={`${choice.id}:${choice.action}`} row={selected} choice={choice.action}
          busy={!!op.busy} error={op.error} onCancel={() => setChoice(undefined)} onSubmit={submit} />}
      </section>}
    </AppModal>
  );
}
