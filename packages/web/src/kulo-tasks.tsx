/** Kulo Task Projections: Center Task Projection, deliverables, subagents, & re-exports. */
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Button, Chip, ProgressBar, Spinner, TextArea } from "@heroui/react";
import type { ChatReplyReference, SubagentCardView, TicketCardView, TicketRecord, TicketWaitOption } from "@kulo/protocol";
import { ConfirmDialog } from "./components/confirm-dialog";
import { AppModal, StatusAlert } from "./components/ui-primitives";
import { formatAssetSize } from "./features/chat/asset-preview";
import { downloadBlob, fetchAuthFile } from "./features/chat/file-actions";
import { newDeliveryId } from "./features/chat/reliable-outbox";
import {
  TaskFailureActions, TaskQuotaActions, useTaskClock,
  type ResumeModelScope, type TicketAction, type TicketResumeOverrideAction,
} from "./features/tasks/quota-resume-popover";
import {
  compactTaskPaths, formatExternalContextUsage, formatExternalSessionMode, formatTaskEndedAt, isTicketQuotaPaused,
  isTicketRunHealthStuck, labelFor, taskIsRecovering, taskStatusLabel, taskTimeLabel, ticketHasPendingWorkspaceApply,
} from "./features/tasks/task-model";
import { TaskFold, TaskTimeline } from "./features/tasks/task-timeline";
import { HandoffStage, StagedReview } from "./features/tasks/staged-review";
import type { TaskReviewView } from "./features/tasks/use-ticket-review";
import { kuloRest, type TicketDeliverable, type TicketDetailSnapshot } from "./kulo-api";
import type { PreviewableImage } from "./kulo-composer";
import { useI18n } from "./kulo-i18n";
import { KuloIcon } from "./kulo-icon";
import { KuloMarkdown } from "./kulo-markdown";
import { useAbortableResource as useRes, useAsyncAction } from "./lib/async-hooks";
import "./features/tasks/task-detail.css";

export { relativeTime, TaskDispatchCard, TaskStatus } from "./features/tasks/task-rail";
export { scopeTickets, ticketStatusLabel, ticketTone, ticketWaitLabel, type TaskTone } from "./features/tasks/task-model";
export { KuloTaskRail, TaskRailClearAllAction, useTaskRailClearAllHost } from "./features/tasks/task-rail";

const STOPPABLE = new Set(["running", "queued", "pausing", "waiting", "blocked"]);
type PendingOp = { kind: "answer" | "retry" | "close" | "stop"; optionId?: string };
type SubColor = "accent" | "success" | "danger" | "default";
type SubIcon = "check-circle" | "error" | "schedule";
const SUB_CHIPS: Record<SubagentCardView["state"], [SubColor, string, string, SubIcon?]> = {
  running: ["accent", "运行中", "Running"], queued: ["default", "排队中", "Queued", "schedule"],
  waiting: ["default", "等待中", "Waiting", "schedule"], ready: ["success", "已完成", "Done", "check-circle"],
  failed: ["danger", "异常", "Failed", "error"], stopped: ["default", "已停止", "Stopped", "schedule"],
};

export const taskPreviewDocument = (html: string) =>
  `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'">${html}`;

const subChip = (color: SubColor, label: string, icon?: SubIcon, aria?: string) => (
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
    const [color, zh, en, icon] = SUB_CHIPS[s.state];
    const meta = [s.roleLabel || s.role, s.readOnly ? t("只读", "Read-only") : t("可写", "Writable"), s.runs > 1 && `×${s.runs}`].filter(Boolean).join(" · ");
    return (
      <div key={s.id} className="flex min-w-0 flex-col gap-1 px-4 py-3" role="listitem">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-1">
            <span className="break-words text-sm font-medium text-foreground">{s.name}</span>
            <span className="break-words text-xs text-muted">{meta}</span>
          </div>
          {subChip(color, t(zh, en), icon)}
        </div>
        {s.lastSummary && (
          <TaskFold cls="min-w-0" tCls="kulo-task-event-trigger min-h-8 py-1" bCls="py-1" trigger={<span className="min-w-0 truncate text-xs text-muted">{s.lastSummary}</span>}>
            <p className="whitespace-pre-wrap break-words text-xs text-muted">{s.lastSummary}</p>
          </TaskFold>
        )}
      </div>
    );
  });
  const hdr = (
    <span className="inline-flex min-w-0 flex-wrap items-center gap-2">
      <span>{t("协作队友", "Teammates")} ({subs.length})</span>
      {run > 0 && subChip("accent", t(`${run} 运行中`, `${run} active`), undefined, t("队友运行中", "Teammates running"))}
    </span>
  );
  return (
    <TaskFold level={2} open={run > 0} cls="kulo-task-detail-disclosure" tCls="kulo-task-detail-trigger" bCls="pt-1 pb-4" trigger={hdr}>
      <div className="kulo-list-surface flex min-w-0 flex-col divide-y divide-separator overflow-hidden" role="list" aria-label={t("协作队友列表", "Teammates list")}>
        {rows}
      </div>
    </TaskFold>
  );
}

const Feedback = ({ err, spin, text, children }: { err?: boolean; spin?: boolean; text: string; children?: ReactNode }) => (
  <div className={`flex min-w-0 flex-wrap items-center gap-2 break-words text-xs ${err ? "text-danger" : "text-muted"}`} role={err ? "alert" : "status"}>
    {spin && <Spinner size="sm" />}<span>{text}</span>{children}
  </div>
);

function TaskDeliverables({ ticket: tk, connected: conn }: { ticket: TicketRecord; connected: boolean }) {
  const { t } = useI18n();
  const [pv, setPv] = useState<TicketDeliverable>();
  const [dlId, setDlId] = useState<string>();
  const ctrl = useRef<AbortController>(undefined);
  useEffect(() => () => ctrl.current?.abort(), []);
  const opts = (fb: string, enabled = true) => ({ enabled, keepPreviousOnReload: false, fallbackError: fb });
  const list = useRes((s) => kuloRest.getTicketDeliverables(tk.id, s), [tk.id, tk.latestReport?.at], opts(t("交付文件加载失败", "Failed to load delivered files")));
  const html = useRes((s) => fetchAuthFile(pv!.url, { signal: s }).then((r) => r.text()), [pv], opts(t("预览加载失败", "Failed to load preview"), Boolean(pv)));
  const dl = useAsyncAction(async (f: TicketDeliverable) => {
    ctrl.current?.abort();
    const c = (ctrl.current = new AbortController());
    setDlId(f.id);
    try {
      const blob = await (await fetchAuthFile(f.url, { signal: c.signal })).blob();
      if (!c.signal.aborted) downloadBlob(blob, f.name);
    } finally {
      if (!c.signal.aborted) setDlId(undefined);
    }
  }, { fallbackError: t("下载失败", "Download failed") });

  const { files = [], missing = [] } = list.data ?? {};
  const error = dl.error ?? list.error;
  return (
    <>
      {list.loading && <Feedback spin text={t("正在加载交付文件…", "Loading delivered files…")} />}
      {files.length > 0 && (
        <ul className="flex flex-col gap-2" aria-label={t("交付文件", "Delivered files")}>
          {files.map((f) => (
            <li key={f.id} className="kulo-task-file">
              <KuloIcon name="attach" size={20} />
              <div className="flex min-w-0 flex-1 flex-col gap-1 break-words">
                <strong className="kulo-item-title">{f.name}</strong>
                <span className="kulo-item-description">{formatAssetSize(f.size)}</span>
              </div>
              <div className="flex flex-wrap gap-2 @max-[480px]:w-full @max-[480px]:justify-end">
                {f.previewable && (
                  <Button variant="primary" size="sm" isDisabled={!conn} aria-label={labelFor("预览文件：", "Preview file: ", f.name)} onPress={() => setPv(f)}>
                    {t("预览", "Preview")}
                  </Button>
                )}
                <Button variant="secondary" size="sm" isDisabled={!conn || dl.busy} isPending={dlId === f.id} aria-label={labelFor("下载文件：", "Download file: ", f.name)} onPress={() => void dl.run(f)}>
                  {t("下载", "Download")}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {missing.length > 0 && <p className="kulo-item-description" role="status">{t("文件不可用：", "File unavailable: ")}{missing.join(t("、", ", "))}</p>}
      {error && (
        <Feedback err text={error}>
          <Button size="sm" variant="ghost" isDisabled={!conn} onPress={() => {
            dl.clearError();
            void list.reload();
          }}>{t("重新加载", "Reload")}</Button>
        </Feedback>
      )}
      <AppModal
        open={Boolean(pv)} onClose={() => setPv(undefined)} title={pv?.name} closeLabel={t("关闭文件预览", "Close file preview")}
        size="full" scroll="inside" dialogClassName="flex min-w-0 flex-col h-full" bodyClassName="flex-1 min-h-0"
      >
        {html.error ? (
          <Feedback err text={html.error}><Button size="sm" variant="secondary" onPress={() => void html.reload()}>{t("重试", "Retry")}</Button></Feedback>
        ) : html.data === null ? (
          <Feedback spin text={t("正在加载预览…", "Loading preview…")} />
        ) : (
          <iframe
            title={labelFor("预览：", "Preview: ", pv?.name)} sandbox="allow-scripts" referrerPolicy="no-referrer"
            srcDoc={taskPreviewDocument(html.data)} className="h-full min-h-[55dvh] w-full rounded-lg border border-border bg-surface"
          />
        )}
      </AppModal>
    </>
  );
}

function TaskResult({ ticket, summary, connected }: { ticket: TicketRecord; summary?: string; connected: boolean }) {
  const { t } = useI18n();
  const completed = ticket.status === "ready" || ticket.status === "closed";
  const reportSummary = ticket.latestReport?.summary ?? ticket.userSummary ?? ticket.goal;
  const deliv = ticket.latestReport?.deliverable;
  const detailedFiles = completed && Boolean(deliv && compactTaskPaths(deliv, ticket) !== deliv);
  const trimmed = deliv?.trim();
  const result = completed || summary === undefined ? (detailedFiles ? reportSummary : trimmed || reportSummary)
    : trimmed && trimmed !== summary.trim() && trimmed !== reportSummary.trim() ? deliv : undefined;
  if (!result) return null;
  const display = compactTaskPaths(result, ticket);
  const fullReport = detailedFiles ? deliv : display !== result ? result : undefined;
  return (
    <section className="kulo-task-detail-result" aria-labelledby="task-result-heading">
      <h2 id="task-result-heading" className="kulo-group-title">{completed && (!ticket.handoff || ticket.handoff.stage === "delivered") ? t("交付结果", "Deliverables") : t("执行结果", "Execution result")}</h2>
      {completed && <TaskDeliverables ticket={ticket} connected={connected} />}
      <article className="kulo-task-result-content"><KuloMarkdown text={display} /></article>
      {fullReport && fullReport !== display && (
        <TaskFold level={3} tCls="kulo-task-detail-trigger" bCls="kulo-task-result-content" trigger={<span>{t("交付说明", "Delivery notes")}</span>}>
          <KuloMarkdown text={fullReport} />
        </TaskFold>
      )}
    </section>
  );
}

export function KuloTaskReview({ view, onClose, onRetry }: { view: TaskReviewView; onClose: () => void; onRetry: () => void }) {
  const { t } = useI18n();
  const target = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const id = requestAnimationFrame(() => target.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(id);
  }, [view.state]);
  if (view.state === "read") return (
    <div className="mc-projection-scroll" ref={target} tabIndex={-1} aria-label={t("任务结果", "Task result")}>
      <div className="kulo-task-detail">
        <TaskResult ticket={view.ticket} connected />
      </div>
    </div>
  );
  const text = view.state === "stopped" ? t("该任务已停止", "This task has stopped")
    : view.state === "unavailable" ? t("访问权限已变更", "Access changed")
    : view.state === "offline" ? t("连接中枢后可重新核实访问权限。", "Reconnect to the Hub to verify access.")
    : view.state === "changed" ? t("请重新查看当前结果。", "Open the current result to verify access.")
    : t("无法加载任务详情", "Could not load task details");
  return (
    <div ref={target} tabIndex={-1} className="mx-auto flex w-full max-w-[520px] flex-1 flex-col items-center justify-center gap-3 px-4">
      {view.state === "loading" ? <Spinner size="lg" aria-label={t("加载任务详情", "Loading task details")} />
        : view.state === "error" ? <StatusAlert status="danger" className="rounded-2xl p-4" title={text}>{view.message}</StatusAlert>
        : <p className="text-sm" role="status">{text}</p>}
      <div className="flex items-center gap-2">
        <Button variant="ghost" size="sm" onPress={onClose}>{t("返回对话", "Back to chat")}</Button>
        {(view.state === "error" || view.state === "changed") && (
          <Button variant="secondary" size="sm" onPress={onRetry}>{view.state === "changed" ? t("查看结果", "View result") : t("重试加载", "Retry")}</Button>
        )}
      </div>
    </div>
  );
}

const WarnSection = ({ label, chip, children }: { label?: string; chip: string; children: ReactNode }) => (
  <section className="flex flex-col gap-3 rounded-2xl border border-warning/40 bg-warning-soft/30 p-4" aria-label={label}>
    <div className="flex items-center gap-2"><Chip size="sm" variant="soft" color="warning"><KuloIcon name="help" filled size={14} /><span>{chip}</span></Chip></div>
    {children}
  </section>
);

export interface KuloTaskProjectionProps extends ResumeModelScope {
  detail: TicketDetailSnapshot; detailLoading?: boolean; detailError?: string | null; onRetryInspect?: () => void;
  connected?: boolean; canQueueActions?: boolean; pendingAnswer?: { text: string; commandId: string }; pendingStop?: boolean;
  roleLabel: string; onAnswerBlocker: (ticketId: string, answer: string, commandId: string, decisionOptionId?: string) => Promise<void>;
  onStop: (ticketId: string, reason?: string) => Promise<void> | void; onRetry: TicketAction;
  onResumeOverride?: TicketResumeOverrideAction;
  onArchiveClose: TicketAction; onDefer: () => void; onOpenOrigin?: () => void; onOpenProject?: () => void;
  projectName?: string; deviceName?: string; onPreviewImage?: (image: PreviewableImage) => void;
  onReply?: (reply: ChatReplyReference) => void;
}

interface UiState {
  answer: string; submitted: { text: string; atUpdatedAt: number } | null;
  answerError: string | null; controlError: string | null; confirmDialog: "stop" | "discard" | null;
}
const EMPTY_UI: UiState = { answer: "", submitted: null, answerError: null, controlError: null, confirmDialog: null };

export function KuloTaskProjection(p: KuloTaskProjectionProps) {
  const { detail, detailLoading = false, detailError = null, connected = true, canQueueActions = connected, pendingStop = false, roleLabel } = p;
  const { t } = useI18n();
  const { ticket, transcript, live } = detail;
  const [ui, setUi] = useState<UiState>(EMPTY_UI);
  const [pendingOps, setPendingOps] = useState<Partial<Record<string, PendingOp>>>({});
  const patchUi = (next: Partial<UiState>) => setUi((c) => ({ ...c, ...next }));
  const rt = useRef({ flights: new Set<string>(), cmd: null as { ticketId: string; text: string; commandId: string } | null, activeId: ticket.id, composing: false });
  rt.current.activeId = ticket.id;
  const overviewRef = useRef<HTMLHeadingElement>(null);

  const localOp = pendingOps[ticket.id];
  const submitting = localOp?.kind === "answer" || Boolean(p.pendingAnswer);
  const pendingCtrl = localOp && localOp.kind !== "answer" ? localOp.kind : pendingStop ? "stop" : undefined;
  const stopOptId = localOp?.kind === "stop" ? localOp.optionId : undefined;
  const disabled = !canQueueActions || Boolean(pendingCtrl) || submitting;

  useEffect(() => {
    rt.current.cmd = null;
    rt.current.composing = false;
    setUi(EMPTY_UI);
  }, [ticket.id]);
  useEffect(() => void (ui.submitted && ticket.updatedAt !== ui.submitted.atUpdatedAt && patchUi({ submitted: null })), [ticket.updatedAt, ui.submitted]);

  const now = useTaskClock();
  const reportSummary = ticket.latestReport?.summary ?? ticket.userSummary ?? ticket.goal;
  const rawStop = ticket.stoppedReason?.trim();
  const summary = (ticket.status === "stopped" && rawStop ? (rawStop === "Stopped by user" ? t("已由用户停止", "Stopped by user") : rawStop) : undefined) || reportSummary;
  const question = ticket.waiting?.detail ?? ticket.latestReport?.question ?? reportSummary;
  const options: readonly TicketWaitOption[] = ticket.waiting?.options ?? [];
  const recovering = taskIsRecovering(ticket);
  const pendingApply = ticketHasPendingWorkspaceApply(ticket);
  const checking = ticket.handoff?.stage === "verifying" || ticket.handoff?.stage === "stopping";
  const failed = ticket.status === "failed";
  const needsAnswer = ticket.status === "blocked" || (ticket.status === "waiting" && ticket.waiting?.reason === "user");
  const completed = ticket.status === "ready" || ticket.status === "closed";

  const setOp = (id: string, op?: PendingOp) => setPendingOps((cur) => {
    const next = { ...cur };
    if (op) next[id] = op;
    else delete next[id];
    return next;
  });
  const runOp = async (op: PendingOp, fn: (id: string) => Promise<void> | void, onErr: (err: unknown) => void) => {
    const id = ticket.id;
    if (disabled || rt.current.flights.has(id)) return;
    rt.current.flights.add(id);
    setOp(id, op);
    try {
      await fn(id);
    } catch (err) {
      if (rt.current.activeId === id) onErr(err);
    } finally {
      rt.current.flights.delete(id);
      setOp(id);
    }
  };
  const submitDecision = (rawText: string, optionId?: string) => {
    const clean = rawText.trim();
    if (!clean) return;
    const dedup = optionId ? `${optionId}:${clean}` : clean;
    const cmdId = (rt.current.cmd?.ticketId === ticket.id && rt.current.cmd.text === dedup ? rt.current.cmd.commandId : undefined) ?? newDeliveryId(`ans:${ticket.id}`);
    rt.current.cmd = { ticketId: ticket.id, text: dedup, commandId: cmdId };
    patchUi({ answerError: null });
    void runOp({ kind: "answer" }, async (id) => {
      await p.onAnswerBlocker(id, clean, cmdId, optionId);
      if (rt.current.activeId !== id) return;
      rt.current.cmd = null;
      patchUi({ submitted: { text: clean, atUpdatedAt: ticket.updatedAt }, ...(optionId ? {} : { answer: "" }) });
    }, (err) => patchUi({ answerError: err instanceof Error ? err.message : t("提交回复失败，输入内容已保留。", "Failed to submit your reply. Your input has been kept.") }));
  };
  const runControl = (kind: "retry" | "close" | "stop", handler: TicketAction, optionId?: string) => {
    patchUi({ controlError: null });
    return runOp({ kind, optionId }, handler, (err) => {
      const fb = kind === "stop" ? t("停止任务失败，请重试。", "Failed to stop task. Try again.")
        : kind === "close" ? t("关闭任务失败，请重试。", "Failed to close task. Try again.") : t("重试失败，请重试。", "Retry failed. Try again.");
      patchUi({ controlError: err instanceof Error ? err.message : fb });
    });
  };

  const quotaPaused = isTicketQuotaPaused(ticket);
  const runStuck = isTicketRunHealthStuck(ticket);
  const ext = ticket.externalExecution;
  // While inspection is loading, the projected ticket is the card itself.
  const resumeTicket: TicketRecord & Partial<TicketCardView> = ext ? {
    ...ticket, externalAgentKind: ext.binding.kind, externalClientId: ext.clientId ?? ticket.quotaPause?.externalClientId,
    requestedModelId: ext.requestedModelId ?? ext.modelRequirement?.modelId, externalModelId: ext.confirmedModelId,
  } : ticket;
  const endedInfo = formatTaskEndedAt(ticket, now);
  const metrics = [
    [t("任务编号", "Task ID"), ticket.id], [t("执行角色", "Execution role"), roleLabel],
    [t("耗时", "Duration"), taskTimeLabel(ticket, now)],
    [ticket.status === "ready" ? t("完成时间", "Completed") : t("结束时间", "Ended"), endedInfo?.label],
    [t("轮次", "Run"), t(`第 ${ticket.runEpoch} 轮`, `Run ${ticket.runEpoch}`)],
    [t("上下文用量", "Context usage"), formatExternalContextUsage(ticket.externalExecution?.contextUsage)],
    [t("会话模式", "Session mode"), formatExternalSessionMode(ticket.externalExecution?.activeSessionMode)],
  ].filter((e): e is [string, string] => Boolean(e[1]));
  const infoRows: [string, string | undefined, string?][] = [
    [t("任务目标", "Goal"), ticket.goal], [t("范围", "Scope"), ticket.scope],
    [t("验收要求", "Acceptance criteria"), ticket.acceptance], [t("设备", "Device"), p.deviceName?.trim() || ticket.envId],
    [t("工作目录", "Working directory"), ticket.workspaceDir, "kulo-task-workspace"],
    [t("草稿目录", "Scratch directory"), ticket.scratchDir, "kulo-task-workspace"],
  ];
  const isStopDialog = ui.confirmDialog === "stop";
  const stopSuffix = ticket.waiting?.reason === "env" || ticket.cleanupPending
    ? t("设备重新连接后清理旧执行。", " Previous execution will be cleaned up when the device reconnects.") : "";

  return (
    <div className="mc-projection-scroll" data-kulo-navigation-key={`task:${ticket.id}`} data-kulo-navigation="content">
      <div className="kulo-task-detail">
        <section className="kulo-task-overview" aria-label={t("任务概况", "Task overview")}>
          <HandoffStage ticket={ticket} deviceName={p.deviceName} />
          <dl className="kulo-task-detail-metrics">{metrics.map(([l, v]) => <div key={l}><dt className="sr-only">{l}</dt><dd>{v}</dd></div>)}</dl>
          <div className="kulo-task-detail-controls">
            <div className="kulo-task-detail-links">
              {p.onOpenOrigin && <Button size="sm" variant="ghost" onPress={p.onOpenOrigin}><KuloIcon name="forum" size={15} />{t("原会话", "Original conversation")}</Button>}
              {p.onOpenProject && <Button size="sm" variant="ghost" onPress={p.onOpenProject}><KuloIcon name="folder" size={15} /><span className="truncate">{p.projectName || t("目标项目", "Target project")}</span></Button>}
            </div>
            {failed && !checking ? (
              <TaskFailureActions
                key={ticket.id} ticket={ticket} connected={connected} canQueueActions={canQueueActions} onIgnore={p.onArchiveClose}
                onRetry={async (id) => {
                  await p.onRetry(id);
                  requestAnimationFrame(() => overviewRef.current?.focus({ preventScroll: true }));
                }}
              />
            ) : (
              <div className="kulo-task-action-buttons">
                {STOPPABLE.has(ticket.status) && (
                  <Button
                    size="sm" variant="tertiary" aria-label={labelFor("停止任务：", "Stop task: ", ticket.title)}
                    isDisabled={disabled} isPending={pendingCtrl === "stop" && !stopOptId} onPress={() => patchUi({ confirmDialog: "stop" })}
                  >
                    {pendingCtrl === "stop" && !stopOptId && <Spinner size="sm" color="current" />}{t("停止任务", "Stop task")}
                  </Button>
                )}
                {ticket.status === "blocked" && !checking && (
                  <Button
                    size="sm" variant="secondary" aria-label={labelFor("重试任务：", "Retry task: ", ticket.title)}
                    isDisabled={disabled} isPending={pendingCtrl === "retry"} onPress={() => void runControl("retry", p.onRetry)}
                  >
                    {pendingCtrl === "retry" && <Spinner size="sm" color="current" />}{t("重试", "Retry")}
                  </Button>
                )}
                {(ticket.status === "ready" || ticket.status === "stopped") && (
                  <Button
                    size="sm" variant="tertiary" isDisabled={disabled} isPending={pendingCtrl === "close"}
                    aria-label={pendingApply ? labelFor("丢弃并关闭任务：", "Discard and close task: ", ticket.title) : labelFor("关闭任务：", "Close task: ", ticket.title)}
                    onPress={() => (pendingApply ? patchUi({ confirmDialog: "discard" }) : void runControl("close", p.onArchiveClose))}
                  >
                    {pendingCtrl === "close" ? <Spinner size="sm" color="current" /> : <KuloIcon name="archive" size={15} />}
                    {pendingApply ? t("丢弃并关闭", "Discard & close") : t("关闭任务", "Close task")}
                  </Button>
                )}
              </div>
            )}
          </div>
          {ui.controlError && <p className="kulo-task-action-error" role="alert">{ui.controlError}</p>}
        </section>

        {(quotaPaused || runStuck) && p.onResumeOverride && (
          <WarnSection
            label={quotaPaused ? t("额度暂停处理", "Quota pause recovery") : t("停滞告警恢复", "Stuck task recovery")}
            chip={quotaPaused ? t("额度暂停", "Quota paused") : t("任务疑似停滞", "Task appears stuck")}
          >
            <p className="text-sm text-foreground">
              {quotaPaused
                ? (ticket.quotaPause?.errorMessage ?? ticket.waiting?.detail ?? t("当前模型额度已耗尽，任务已暂停并保留既有改动。", "Model quota exhausted. Progress and staged changes are preserved."))
                : (ticket.runHealthStuck?.reason ?? (resumeTicket.requestedModelId
                  ? t("任务持续重复或停滞，请重试。", "The task stalled or repeated steps. Try again.")
                  : t("检测到任务连续重复或停滞，可切换更强模型继续。", "Repeated loop or stall detected. Switch to a stronger model to continue.")))}
            </p>
            <TaskQuotaActions
              ticket={resumeTicket}
              providers={p.providers} externalClients={p.externalClients} envs={p.envs} defaultProvider={p.defaultProvider} defaultModel={p.defaultModel}
              canQueueActions={!disabled} onResumeOverride={p.onResumeOverride} onStop={quotaPaused ? (id) => runControl("stop", (tid) => p.onStop(tid)) : undefined}
            />
          </WarnSection>
        )}

        {!completed && !needsAnswer && !quotaPaused && (
          <section className="kulo-task-progress" aria-labelledby="task-overview-heading">
            <div className="kulo-task-overview-heading">
              <KuloIcon name={recovering ? "refresh" : failed ? "error" : "task-alt"} size={18} />
              <h2 id="task-overview-heading" className="kulo-group-title" ref={overviewRef} tabIndex={-1}>
                {recovering ? t("正在尝试其他方案", "Trying another approach") : failed ? t("失败原因", "Failure reason") : (ticket.status === "waiting" || ticket.status === "stopped") ? taskStatusLabel(ticket) : t("最新进展", "Latest progress")}
              </h2>
            </div>
            <div className="kulo-task-detail-summary"><KuloMarkdown text={summary} /></div>
            {(ticket.status === "running" || ticket.status === "pausing" || recovering) && (
              <ProgressBar aria-label={recovering ? t("正在恢复任务", "Recovering task") : t("任务执行中", "Task running")} isIndeterminate size="sm" className="w-full">
                <ProgressBar.Track><ProgressBar.Fill /></ProgressBar.Track>
              </ProgressBar>
            )}
          </section>
        )}

        {needsAnswer && !checking && (
          <WarnSection chip={t("问题待确认", "Needs your decision")}>
            <blockquote className="text-sm font-medium text-foreground">{question}</blockquote>
            {ui.submitted ? (
              <p className="text-xs text-muted">{t(`已接收回复（等待任务继续推进）：${ui.submitted.text}`, `Reply received (waiting for task to continue): ${ui.submitted.text}`)}</p>
            ) : (
              <div className="flex flex-col gap-3">
                {options.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t("快捷选项", "Quick choices")}>
                    {options.map((opt, idx) => {
                      const stopOpt = opt.action === "stop";
                      const optPend = stopOpt && pendingCtrl === "stop" && stopOptId === opt.id;
                      return (
                        <Button key={opt.id} size="sm" variant={opt.tone ?? (idx === 0 ? "primary" : "secondary")} isPending={optPend} isDisabled={disabled} onPress={() => {
                          const val = opt.value ?? opt.label;
                          if (stopOpt) void runControl("stop", (id) => p.onStop(id, val), opt.id);
                          else submitDecision(val, opt.id);
                        }}>{optPend && <Spinner size="sm" color="current" />}{opt.label}</Button>
                      );
                    })}
                  </div>
                )}
                <form className="flex flex-col gap-2.5" onSubmit={(e: FormEvent) => {
                  e.preventDefault();
                  submitDecision(ui.answer);
                }}>
                  <TextArea
                    variant="secondary" className="scrollbar" aria-label={t("回答待确认问题", "Answer the pending question")}
                    placeholder={options.length > 0 ? t("或手动输入补充说明、替代方案…", "Or enter custom instructions…") : t("输入你的决定…", "Enter your decision…")}
                    rows={options.length > 0 ? 2 : 3} disabled={submitting || Boolean(pendingCtrl)}
                    value={p.pendingAnswer?.text ?? ui.answer} aria-keyshortcuts="Meta+Enter Control+Enter" fullWidth
                    onChange={(e) => {
                      patchUi({ answer: e.target.value });
                      rt.current.cmd = null;
                    }}
                    onCompositionStart={() => void (rt.current.composing = true)}
                    onCompositionEnd={() => void (rt.current.composing = false)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || rt.current.composing || e.keyCode === 229) return;
                      if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey) {
                        e.preventDefault();
                        submitDecision(ui.answer);
                      }
                    }}
                  />
                  {ui.answerError && <p className="kulo-task-action-error" role="alert">{ui.answerError}</p>}
                  <div className="flex items-center justify-end gap-2">
                    <Button variant="ghost" size="sm" isDisabled={submitting || Boolean(pendingCtrl)} onPress={p.onDefer}>{t("稍后", "Later")}</Button>
                    <Button type="submit" variant={options.length > 0 ? "secondary" : "primary"} size="sm" isPending={submitting} isDisabled={!ui.answer.trim() || disabled}>
                      {submitting ? t("提交中…", "Submitting…") : options.length > 0 ? t("按说明提交", "Submit note") : t("确认提交", "Submit")}
                    </Button>
                  </div>
                </form>
              </div>
            )}
          </WarnSection>
        )}

        {pendingApply && connected && !detailLoading && !detailError && ticket.status === "ready" && !checking && (
          <StagedReview key={ticket.id + ":" + ticket.runEpoch + ":" + ticket.updatedAt} ticket={ticket}
            project={p.projectName ?? ticket.workspaceDir} device={p.deviceName ?? ticket.envId} blocked={disabled} refresh={p.onRetryInspect} />
        )}
        <TaskResult ticket={ticket} summary={summary} connected={connected} />

        <TaskSubagents subagents={detail.subagents} />
        <TaskFold level={2} cls="kulo-task-detail-disclosure" tCls="kulo-task-detail-trigger" bCls="kulo-task-detail-info" trigger={<span>{t("任务信息", "Task information")}</span>}>
          <dl>{infoRows.filter((r) => Boolean(r[1])).map(([l, v, c]) => <div key={l}><dt>{l}</dt><dd className={c}>{v}</dd></div>)}</dl>
        </TaskFold>
        <TaskFold
          level={2} open={false} cls="kulo-task-detail-disclosure" tCls="kulo-task-detail-trigger" bCls="kulo-task-transcript"
          trigger={<span className="flex items-center gap-2"><span>{t("执行过程记录", "Execution history")}{!detailLoading ? ` (${transcript.length})` : ""}</span></span>}
          trailing={(detailLoading || live.busy) && <Spinner size="sm" />}
        >
          {detailError ? (
            <StatusAlert status="danger" className="rounded-xl p-3" action={p.onRetryInspect && <Button size="sm" variant="secondary" isDisabled={!connected} onPress={p.onRetryInspect}>{t("重试加载", "Retry loading")}</Button>}>
              <span className="text-xs">{detailError}</span>
            </StatusAlert>
          ) : detailLoading && !transcript.length ? (
            <div className="flex items-center gap-2 py-4 text-xs text-muted"><Spinner size="sm" /><span>{t("正在加载执行过程记录…", "Loading execution history…")}</span></div>
          ) : !transcript.length && !live.busy ? (
            <p className="py-3 text-xs text-muted">{t("暂无执行过程记录", "No execution history yet")}</p>
          ) : (
            <TaskTimeline transcript={transcript} live={live} ticketId={ticket.id} roleLabel={roleLabel} onPreviewImage={p.onPreviewImage} onReply={p.onReply} />
          )}
        </TaskFold>

        <ConfirmDialog
          open={ui.confirmDialog !== null} status="danger" isConfirmDisabled={disabled} onCancel={() => patchUi({ confirmDialog: null })}
          title={isStopDialog ? t("停止当前任务？", "Stop current task?") : t("丢弃未合入改动并关闭？", "Discard unmerged changes and close?")}
          confirmLabel={isStopDialog ? t("停止任务", "Stop task") : t("丢弃并关闭", "Discard & close")}
          description={isStopDialog
            ? t(`停止「${ticket.title}」，并取消后续执行。${stopSuffix}`, `Stop “${ticket.title}” and cancel subsequent execution.${stopSuffix}`)
            : t(`关闭「${ticket.title}」将丢弃隔离副本中尚未合入的改动并释放项目写锁。`, `Closing “${ticket.title}” will discard unmerged staged changes and release the project write lock.`)}
          onConfirm={() => {
            if (disabled || rt.current.flights.has(ticket.id)) return;
            patchUi({ confirmDialog: null });
            void runControl(isStopDialog ? "stop" : "close", isStopDialog ? (id) => p.onStop(id) : p.onArchiveClose);
          }}
        />
      </div>
    </div>
  );
}
