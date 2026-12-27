import { useEffect, useRef, useState } from "react";
import { Button, Popover, Separator, Spinner, toast } from "@heroui/react";
import type { ArchiveMainConversationResult, LiveContextState, TopicCompactResult } from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { StatusAlert } from "../../components/ui-primitives";
import { kuloRest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { useAbortableResource, useAsyncAction } from "../../lib/async-hooks";
import { builtinMemoryApi } from "../settings/builtin-memory-section";

export function formatContextTokens(tokens: number | undefined): string {
  if (tokens === undefined || !Number.isFinite(tokens) || tokens < 0) return "";
  for (const [unit, cut, suffix] of [[1_000_000, 10, "M"], [1_000, 100, "k"]] as const) {
    if (tokens >= unit) {
      const n = tokens / unit;
      return `${n >= cut || Number.isInteger(n) ? Math.round(n) : n.toFixed(1)}${suffix}`;
    }
  }
  return String(Math.round(tokens));
}

function ArchiveMainDialog(p: {
  open: boolean; frozenConversationId?: number; liveConversationId?: number; connected: boolean;
  longTermMemoryActive?: boolean; onArchiveMain: (id: number) => Promise<ArchiveMainConversationResult>;
  onArchived?: (result: ArchiveMainConversationResult) => void; onClose: () => void; onCloseComplete?: () => void;
}) {
  const { t } = useI18n();
  const [probedLongTerm, setProbedLongTerm] = useState(false);

  useAbortableResource(
    async (signal) => {
      try {
        const s = await builtinMemoryApi.getState(signal);
        return Boolean(s.enabled && !s.blocked);
      } catch {
        return false;
      }
    },
    [p.open, p.connected, p.longTermMemoryActive],
    { enabled: p.open && p.connected && p.longTermMemoryActive === undefined, onSuccess: setProbedLongTerm },
  );

  const archiveAction = useAsyncAction(
    async (id: number) => {
      const res = await p.onArchiveMain(id);
      p.onArchived?.(res);
      p.onClose();
      if (!res.archived) return void toast(t("当前主对话暂无可归档内容", "Nothing to archive in the main chat yet"));
      const flushed = res.memoryFlush === "scheduled" || res.memoryFlush === "merged_pending";
      toast.success(flushed
        ? t("已归档主对话，后台正在整理记忆", "Main chat archived; extracting notes in the background")
        : t("已归档主对话并开始新对话", "Main chat archived and started fresh"));
    },
    { fallbackError: t("归档主对话失败，请稍后重试。", "Could not archive the main conversation. Try again.") },
  );

  useEffect(() => {
    if (!p.open) {
      archiveAction.clearError();
      setProbedLongTerm(false);
    } else if (!archiveAction.busy && p.frozenConversationId !== undefined && p.liveConversationId !== undefined && p.liveConversationId !== p.frozenConversationId) {
      p.onClose();
    }
  }, [p.open, archiveAction.busy, p.frozenConversationId, p.liveConversationId, p.onClose]);

  const effectiveLongTerm = p.longTermMemoryActive ?? probedLongTerm;
  return (
    <ConfirmDialog
      open={p.open} status="warning" title={t("归档并开始新对话", "Archive & start fresh")}
      confirmLabel={t("归档并开始新对话", "Archive & start fresh")} cancelLabel={t("取消", "Cancel")}
      isPending={archiveAction.busy} isConfirmDisabled={!p.connected || p.frozenConversationId === undefined}
      isKeyboardDismissDisabled={archiveAction.busy} onCancel={p.onClose} onCloseComplete={p.onCloseComplete}
      onConfirm={() => { if (p.connected && p.frozenConversationId !== undefined) void archiveAction.run(p.frozenConversationId); }}
      description={(
        <div className="flex flex-col gap-3">
          <p className="text-sm text-muted">
            {effectiveLongTerm
              ? t("当前主对话将移入「已归档会话」，后台自动整理未提取内容到记忆，随后开始空白主对话。", "Moves this main chat to Archived Conversations, extracts remaining notes to memory in the background, and starts a blank main chat.")
              : t("当前主对话将移入「已归档会话」，本地工作记忆保留关键结论，随后开始空白主对话。", "Moves this main chat to Archived Conversations, keeps key local working-memory notes, and starts a blank main chat.")}
          </p>
          {archiveAction.error && <StatusAlert status="danger">{archiveAction.error}</StatusAlert>}
        </div>
      )}
    />
  );
}

export interface TopicContextMenuProps {
  topicId: string; conversationId?: number; isMasterTopic?: boolean; isArchivedTopic?: boolean; isLocalTopic: boolean;
  isMainBrain?: boolean; connected: boolean; liveBusy: boolean; hasMessages?: boolean; hasPendingOutbox?: boolean;
  longTermMemoryActive?: boolean; context?: LiveContextState; onCompact?: (topicId: string) => Promise<TopicCompactResult>;
  onArchiveMain?: (expectedConversationId: number) => Promise<ArchiveMainConversationResult>;
  onMainArchived?: (result: ArchiveMainConversationResult) => void;
}

export function TopicContextMenu({
  topicId, conversationId, isMasterTopic = false, isArchivedTopic = false, isLocalTopic, isMainBrain = false,
  connected, liveBusy, hasMessages = true, hasPendingOutbox = false, longTermMemoryActive, context,
  onCompact = (id) => kuloRest.compactTopic(id), onArchiveMain = (id) => kuloRest.archiveMainConversation(id), onMainArchived,
}: TopicContextMenuProps) {
  const { t } = useI18n();
  const [st, setSt] = useState<{ open: boolean; archiveOpen: boolean; frozenConvId?: number; submitting: boolean; feedback: { tone: "info" | "danger"; text: string } | null }>({
    open: false, archiveOpen: false, submitting: false, feedback: null,
  });
  const patch = (next: Partial<typeof st>) => setSt((c) => ({ ...c, ...next }));
  const activeKey = `${topicId}:${conversationId ?? ""}`;
  const refs = useRef({ key: activeKey, dialog: null as HTMLElement | null, trigger: null as HTMLButtonElement | null });
  const isCompacting = Boolean(context?.compacting);

  useEffect(() => {
    refs.current.key = activeKey;
    patch({ submitting: false, feedback: null });
  }, [activeKey]);
  useEffect(() => {
    if (st.open && isCompacting && (!document.activeElement || document.activeElement === document.body)) refs.current.dialog?.focus();
  }, [st.open, isCompacting]);

  const isAcpNoCtx = Boolean(isMainBrain && context?.tokens === undefined);
  if (isLocalTopic || (isAcpNoCtx && !isMasterTopic)) return null;

  const hasError = !isAcpNoCtx && Boolean(context?.compactionError);
  const isWarning = !isAcpNoCtx && !hasError && context?.tokens !== undefined && context.warnLimit > 0 && context.tokens >= context.warnLimit;
  const tokensLabel = context?.tokens !== undefined ? t(`约 ${formatContextTokens(context.tokens)}`, `~${formatContextTokens(context.tokens)}`) : t("未知", "Unknown");
  const hasThreshold = Boolean(context && context.softLimit > 0);
  const softLimitLabel = hasThreshold && context ? formatContextTokens(context.softLimit) : "";
  const triggerLabel = isAcpNoCtx ? t("归档并开始新对话", "Archive and start new conversation")
    : hasError ? t("上下文整理异常", "Context compaction issue")
    : context ? (hasThreshold ? t(`上下文 ${tokensLabel} · 整理阈值 ${softLimitLabel}`, `Context ${tokensLabel} · compact threshold ${softLimitLabel}`) : t(`上下文 ${tokensLabel}`, `Context ${tokensLabel}`))
    : t("上下文", "Context");

  const handleCompact = async () => {
    const key = activeKey;
    if (!connected || isLocalTopic || isArchivedTopic || st.submitting || liveBusy || isCompacting) return;
    patch({ submitting: true, feedback: null });
    try {
      const res = await onCompact(topicId);
      if (refs.current.key === key) {
        patch({ feedback: { tone: "info", text: res.compacted ? t("已开始整理上下文", "Compacting context") : t("当前暂无可整理的历史内容", "Nothing to compact yet") } });
      }
    } catch (error) {
      if (refs.current.key === key) {
        patch({ feedback: { tone: "danger", text: error instanceof Error ? error.message : t("整理上下文失败", "Could not compact context") } });
      }
    } finally {
      if (refs.current.key === key) patch({ submitting: false });
    }
  };

  const canManualCompact = !isAcpNoCtx && !isMainBrain;
  const hasActions = canManualCompact || isMasterTopic;
  const canArchiveMain = isMasterTopic && connected && !liveBusy && !isCompacting && hasMessages && !hasPendingOutbox && conversationId !== undefined;
  return (
    <>
      <Popover isOpen={st.open} onOpenChange={(open) => patch({ open })}>
        <Button ref={(el) => { refs.current.trigger = el; }} size="sm" isIconOnly variant="ghost" className="kulo-window-control relative" aria-label={triggerLabel} isDisabled={!connected}>
          {isCompacting
            ? <Spinner size="sm" aria-label={t("正在整理上下文", "Compacting context")} />
            : <KuloIcon name="history" size={18} className={hasError ? "text-danger" : isWarning ? "text-warning" : undefined} />}
        </Button>
        <Popover.Content placement="bottom end" className="w-[280px] max-w-[calc(100vw-24px)] motion-reduce:animate-none">
          <Popover.Dialog ref={(el) => { refs.current.dialog = el; }} aria-label={isAcpNoCtx ? t("主会话操作", "Main conversation actions") : undefined} className="flex flex-col gap-3 outline-none">
            {!isAcpNoCtx && (
              <>
                <div className="flex items-center justify-between gap-2">
                  <Popover.Heading className="text-sm font-semibold text-foreground">{t("上下文", "Context")}</Popover.Heading>
                  {isCompacting && <span className="inline-flex items-center gap-1.5 text-xs text-muted"><Spinner size="sm" aria-label={t("整理中", "Compacting")} />{t("整理中", "Compacting")}</span>}
                </div>
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-baseline justify-between gap-2 text-sm">
                    <span className="text-muted">{t("当前占用", "Active")}</span>
                    <span className="font-medium text-foreground">{hasThreshold ? t(`${tokensLabel} · 整理阈值 ${softLimitLabel}`, `${tokensLabel} · target ${softLimitLabel}`) : tokensLabel}</span>
                  </div>
                  {context && context.window > 0 && (
                    <div className="flex items-baseline justify-between gap-2 text-xs text-muted">
                      <span>{t("模型窗口", "Model window")}</span>
                      <span>{formatContextTokens(context.window)}</span>
                    </div>
                  )}
                </div>
                {context?.compactionError && <StatusAlert status="warning">{context.compactionError}</StatusAlert>}
                {st.feedback && (st.feedback.tone === "danger" ? <StatusAlert status="danger">{st.feedback.text}</StatusAlert> : <p className="text-xs text-muted">{st.feedback.text}</p>)}
                {hasActions && <Separator />}
              </>
            )}
            {hasActions && (
              <div className="flex flex-col gap-2">
                {canManualCompact && (
                  <Button size="sm" variant="secondary" className="w-full" isDisabled={!connected || liveBusy || isCompacting || isArchivedTopic} isPending={st.submitting} onPress={() => void handleCompact()}>
                    {t("整理上下文", "Compact context")}
                  </Button>
                )}
                {isMasterTopic && (
                  <Button size="sm" variant="secondary" className="w-full" isDisabled={!canArchiveMain} onPress={() => patch({ frozenConvId: conversationId, open: false, archiveOpen: true })}>
                    {t("归档并开始新对话", "Archive and start new conversation")}
                  </Button>
                )}
              </div>
            )}
          </Popover.Dialog>
        </Popover.Content>
      </Popover>
      {isMasterTopic && (
        <ArchiveMainDialog
          open={st.archiveOpen} frozenConversationId={st.frozenConvId} liveConversationId={conversationId} connected={connected}
          longTermMemoryActive={longTermMemoryActive} onArchiveMain={onArchiveMain} onArchived={onMainArchived}
          onClose={() => patch({ archiveOpen: false })}
          onCloseComplete={() => {
            patch({ frozenConvId: undefined });
            requestAnimationFrame(() => refs.current.trigger?.focus({ preventScroll: true }));
          }}
        />
      )}
    </>
  );
}
