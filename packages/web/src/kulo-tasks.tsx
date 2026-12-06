/** Kulo Task Projections: Center Task Projection + re-exports of badges & rail (HeroUI v3). */
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Button, Chip, Disclosure, ProgressBar, Spinner, TextArea } from "@heroui/react";
import type { ChatReplyReference, ExternalClientConnection, ProviderCatalogItem, TicketWaitOption } from "@kulo/protocol";
import { ConfirmDialog } from "./components/confirm-dialog";
import { StatusAlert } from "./components/ui-primitives";
import { newDeliveryId } from "./features/chat/reliable-intents";
import { TaskQuotaActions, type TicketResumeOverrideAction } from "./features/tasks/quota-resume-popover";
import { TaskDeliverables } from "./features/tasks/task-deliverables";
import { TaskFailureActions, type TicketAction } from "./features/tasks/task-failure-actions";
import {
  compactTaskPaths, formatExternalContextUsage, formatExternalSessionMode, isTicketQuotaPaused,
  isTicketRunHealthStuck, taskIsRecovering, taskStatusLabel, taskTimeLabel, ticketHasPendingWorkspaceApply,
} from "./features/tasks/task-model";
import { TaskSubagents } from "./features/tasks/task-subagents";
import { TaskTimeline } from "./features/tasks/task-timeline";
import { useTaskClock } from "./features/tasks/use-task-clock";
import type { TicketDetailSnapshot } from "./kulo-api";
import type { PreviewableImage } from "./kulo-composer";
import { useI18n } from "./kulo-i18n";
import { KuloIcon } from "./kulo-icon";
import { KuloMarkdown } from "./kulo-markdown";
import "./features/tasks/task-detail.css";

export { relativeTime, TaskDispatchCard, TaskStatus } from "./components/task-badges";
export { scopeTickets, ticketStatusLabel, ticketTone, ticketWaitLabel, type TaskTone } from "./features/tasks/task-model";
export { KuloTaskRail } from "./features/tasks/task-rail";
export { TaskRailClearAllAction, useTaskRailClearAllHost } from "./features/tasks/task-rail-clear-all";

const STOPPABLE = new Set(["running", "queued", "pausing", "waiting", "blocked"]);
type PendingOp = { kind: "answer" | "retry" | "close" | "stop"; optionId?: string };

const WarnSection = ({ label, chip, children }: { label?: string; chip: string; children: ReactNode }) => (
  <section className="flex flex-col gap-3 rounded-2xl border border-warning/40 bg-warning-soft/30 p-4" aria-label={label}>
    <div className="flex items-center gap-2"><Chip size="sm" variant="soft" color="warning"><KuloIcon name="help" filled size={14} /><span>{chip}</span></Chip></div>
    {children}
  </section>
);
const TaskDisclosure = ({ title, level = 2, className, defaultExpanded, bodyClass, trailing, children }: {
  title: ReactNode; level?: 2 | 3; className?: string; defaultExpanded?: boolean; bodyClass: string; trailing?: ReactNode; children: ReactNode;
}) => (
  <Disclosure defaultExpanded={defaultExpanded} className={className}>
    <Disclosure.Heading level={level}><Disclosure.Trigger className="kulo-task-detail-trigger">{title}{trailing}<Disclosure.Indicator /></Disclosure.Trigger></Disclosure.Heading>
    <Disclosure.Content><Disclosure.Body className={bodyClass}>{children}</Disclosure.Body></Disclosure.Content>
  </Disclosure>
);

export interface KuloTaskProjectionProps {
  detail: TicketDetailSnapshot; detailLoading?: boolean; detailError?: string | null; onRetryInspect?: () => void;
  connected?: boolean; canQueueActions?: boolean; pendingAnswer?: { text: string; commandId: string }; pendingStop?: boolean;
  roleLabel: string; onAnswerBlocker: (ticketId: string, answer: string, commandId: string, decisionOptionId?: string) => Promise<void>;
  onStop: (ticketId: string, reason?: string) => Promise<void> | void; onRetry: TicketAction;
  onResumeOverride?: TicketResumeOverrideAction; providers?: readonly ProviderCatalogItem[];
  externalClients?: Readonly<Record<string, ExternalClientConnection>>; defaultProvider?: string; defaultModel?: string;
  onArchiveClose: TicketAction; onDefer: () => void; onOpenOrigin?: () => void; onOpenProject?: () => void;
  projectName?: string; deviceName?: string; onPreviewImage?: (image: PreviewableImage) => void;
  onReply?: (reply: ChatReplyReference) => void;
}

interface UiState { answer: string; submitted: { text: string; atUpdatedAt: number } | null; answerError: string | null; controlError: string | null; confirmDialog: "stop" | "discard" | null }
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
  useEffect(() => { if (ui.submitted && ticket.updatedAt !== ui.submitted.atUpdatedAt) patchUi({ submitted: null }); }, [ticket.updatedAt, ui.submitted]);

  const now = useTaskClock();
  const reportSummary = ticket.latestReport?.summary ?? ticket.userSummary ?? ticket.goal;
  const rawStop = ticket.stoppedReason?.trim();
  const summary = (ticket.status === "stopped" && rawStop ? (rawStop === "Stopped by user" ? t("已由用户停止", "Stopped by user") : rawStop) : undefined) || reportSummary;
  const question = ticket.waiting?.detail ?? ticket.latestReport?.question ?? reportSummary;
  const options: readonly TicketWaitOption[] = ticket.waiting?.options ?? [];
  const recovering = taskIsRecovering(ticket);
  const pendingApply = ticketHasPendingWorkspaceApply(ticket);
  const failed = ticket.status === "failed";
  const deliv = ticket.latestReport?.deliverable;
  const needsAnswer = ticket.status === "blocked" || (ticket.status === "waiting" && ticket.waiting?.reason === "user");
  const completed = ticket.status === "ready" || ticket.status === "closed";
  const detailedFiles = completed && Boolean(deliv && compactTaskPaths(deliv, ticket) !== deliv);
  const trimmedDeliv = deliv?.trim();
  const result = completed
    ? (detailedFiles ? reportSummary : trimmedDeliv || reportSummary)
    : trimmedDeliv && trimmedDeliv !== summary.trim() && trimmedDeliv !== reportSummary.trim() ? deliv : undefined;
  const displayResult = result ? compactTaskPaths(result, ticket) : undefined;
  const fullReport = detailedFiles ? deliv : displayResult !== result ? result : undefined;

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
    try { await fn(id); } catch (err) {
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
  const metrics = [
    [t("任务编号", "Task ID"), ticket.id], [t("执行角色", "Execution role"), roleLabel],
    [t("耗时", "Duration"), taskTimeLabel(ticket, now)], [t("轮次", "Run"), t(`第 ${ticket.runEpoch} 轮`, `Run ${ticket.runEpoch}`)],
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

  return (
    <div className="mc-projection-scroll" data-kulo-navigation-key={`task:${ticket.id}`} data-kulo-navigation="content">
      <div className="kulo-task-detail">
        <section className="kulo-task-overview" aria-label={t("任务概况", "Task overview")}>
          <dl className="kulo-task-detail-metrics">{metrics.map(([l, v]) => <div key={l}><dt className="sr-only">{l}</dt><dd>{v}</dd></div>)}</dl>
          <div className="kulo-task-detail-controls">
            <div className="kulo-task-detail-links">
              {p.onOpenOrigin && <Button size="sm" variant="ghost" onPress={p.onOpenOrigin}><KuloIcon name="forum" size={15} />{t("原会话", "Original conversation")}</Button>}
              {p.onOpenProject && <Button size="sm" variant="ghost" onPress={p.onOpenProject}><KuloIcon name="folder" size={15} /><span className="truncate">{p.projectName || t("目标项目", "Target project")}</span></Button>}
            </div>
            {failed ? (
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
                  <Button size="sm" variant="tertiary" aria-label={t(`停止任务：${ticket.title}`, `Stop task: ${ticket.title}`)} isDisabled={disabled} isPending={pendingCtrl === "stop" && !stopOptId} onPress={() => patchUi({ confirmDialog: "stop" })}>
                    {pendingCtrl === "stop" && !stopOptId && <Spinner size="sm" color="current" />}{t("停止任务", "Stop task")}
                  </Button>
                )}
                {ticket.status === "blocked" && (
                  <Button size="sm" variant="secondary" aria-label={t(`重试任务：${ticket.title}`, `Retry task: ${ticket.title}`)} isDisabled={disabled} isPending={pendingCtrl === "retry"} onPress={() => void runControl("retry", p.onRetry)}>
                    {pendingCtrl === "retry" && <Spinner size="sm" color="current" />}{t("重试", "Retry")}
                  </Button>
                )}
                {(ticket.status === "ready" || ticket.status === "stopped") && (
                  <Button size="sm" variant="tertiary" isDisabled={disabled} isPending={pendingCtrl === "close"}
                    aria-label={pendingApply ? t(`丢弃并关闭任务：${ticket.title}`, `Discard and close task: ${ticket.title}`) : t(`关闭任务：${ticket.title}`, `Close task: ${ticket.title}`)}
                    onPress={() => (pendingApply ? patchUi({ confirmDialog: "discard" }) : void runControl("close", p.onArchiveClose))}>
                    {pendingCtrl === "close" ? <Spinner size="sm" color="current" /> : <KuloIcon name="archive" size={15} />}{pendingApply ? t("丢弃并关闭", "Discard & close") : t("关闭任务", "Close task")}
                  </Button>
                )}
              </div>
            )}
          </div>
          {ui.controlError && <p className="kulo-task-action-error" role="alert">{ui.controlError}</p>}
        </section>

        {(quotaPaused || runStuck) && p.onResumeOverride && (
          <WarnSection label={quotaPaused ? t("额度暂停处理", "Quota pause recovery") : t("停滞告警恢复", "Stuck task recovery")} chip={quotaPaused ? t("额度暂停", "Quota paused") : t("任务疑似停滞", "Task appears stuck")}>
            <p className="text-sm text-foreground">
              {quotaPaused
                ? (ticket.quotaPause?.errorMessage ?? ticket.waiting?.detail ?? t("当前模型额度已耗尽，任务已暂停并保留既有改动。", "Model quota exhausted. Progress and staged changes are preserved."))
                : (ticket.runHealthStuck?.reason ?? t("检测到任务连续重复或停滞，可切换更强模型继续。", "Repeated loop or stall detected. Switch to a stronger model to continue."))}
            </p>
            <TaskQuotaActions
              ticket={{ ...ticket, externalAgentKind: ticket.externalExecution?.binding.kind, externalClientId: ticket.quotaPause?.externalClientId, externalModelId: ticket.externalExecution?.modelId }}
              providers={p.providers} externalClients={p.externalClients} defaultProvider={p.defaultProvider} defaultModel={p.defaultModel}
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
            <p className="kulo-task-detail-summary">{summary}</p>
            {(ticket.status === "running" || ticket.status === "pausing" || recovering) && (
              <ProgressBar aria-label={recovering ? t("正在恢复任务", "Recovering task") : t("任务执行中", "Task running")} isIndeterminate size="sm" className="w-full"><ProgressBar.Track><ProgressBar.Fill /></ProgressBar.Track></ProgressBar>
            )}
          </section>
        )}

        {needsAnswer && (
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
                    onCompositionStart={() => { rt.current.composing = true; }} onCompositionEnd={() => { rt.current.composing = false; }}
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

        {result && (
          <section className="kulo-task-detail-result" aria-labelledby="task-result-heading">
            <h2 id="task-result-heading" className="kulo-group-title">{completed ? t("交付结果", "Deliverables") : t("执行结果", "Execution result")}</h2>
            {completed && <TaskDeliverables ticket={ticket} connected={connected} />}
            <article className="kulo-task-result-content"><KuloMarkdown text={displayResult!} /></article>
            {fullReport && fullReport !== displayResult && <TaskDisclosure level={3} title={<span>{t("交付说明", "Delivery notes")}</span>} bodyClass="kulo-task-result-content"><KuloMarkdown text={fullReport} /></TaskDisclosure>}
          </section>
        )}

        <TaskSubagents subagents={detail.subagents} />
        <TaskDisclosure className="kulo-task-detail-disclosure" title={<span>{t("任务信息", "Task information")}</span>} bodyClass="kulo-task-detail-info">
          <dl>{infoRows.filter((r) => Boolean(r[1])).map(([l, v, c]) => <div key={l}><dt>{l}</dt><dd className={c}>{v}</dd></div>)}</dl>
        </TaskDisclosure>
        <TaskDisclosure defaultExpanded={false} className="kulo-task-detail-disclosure" bodyClass="kulo-task-transcript"
          title={<span className="flex items-center gap-2"><span>{t("执行过程记录", "Execution history")}{!detailLoading ? ` (${transcript.length})` : ""}</span></span>}
          trailing={(detailLoading || live.busy) && <Spinner size="sm" />}>
          {detailError ? (
            <StatusAlert status="danger" className="rounded-xl p-3"
              action={p.onRetryInspect && <Button size="sm" variant="secondary" isDisabled={!connected} onPress={p.onRetryInspect}>{t("重试加载", "Retry loading")}</Button>}>
              <span className="text-xs">{detailError}</span>
            </StatusAlert>
          ) : detailLoading && !transcript.length ? (
            <div className="flex items-center gap-2 py-4 text-xs text-muted"><Spinner size="sm" /><span>{t("正在加载执行过程记录…", "Loading execution history…")}</span></div>
          ) : !transcript.length && !live.busy ? (
            <p className="py-3 text-xs text-muted">{t("暂无执行过程记录", "No execution history yet")}</p>
          ) : <TaskTimeline transcript={transcript} live={live} ticketId={ticket.id} roleLabel={roleLabel} onPreviewImage={p.onPreviewImage} onReply={p.onReply} />}
        </TaskDisclosure>

        <ConfirmDialog
          open={ui.confirmDialog !== null} status="danger" isConfirmDisabled={disabled} onCancel={() => patchUi({ confirmDialog: null })}
          title={isStopDialog ? t("停止当前任务？", "Stop current task?") : t("丢弃未合入改动并关闭？", "Discard unmerged changes and close?")}
          confirmLabel={isStopDialog ? t("停止任务", "Stop task") : t("丢弃并关闭", "Discard & close")}
          description={isStopDialog
            ? t(`停止「${ticket.title}」，并取消后续执行。${ticket.waiting?.reason === "env" || ticket.cleanupPending ? "设备重新连接后清理旧执行。" : ""}`, `Stop “${ticket.title}” and cancel subsequent execution.${ticket.waiting?.reason === "env" || ticket.cleanupPending ? " Previous execution will be cleaned up when the device reconnects." : ""}`)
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
