import type { ReactNode } from "react";
import { Button } from "@heroui/react";
import type { FriendlyErrorDescriptor } from "@kulo/protocol";
import { StatusAlert } from "../../components/ui-primitives";
import { KuloIcon } from "../../kulo-icon";
import { useI18n } from "../../kulo-i18n";
import { useAsyncAction } from "../../lib/async-hooks";
import type { PendingSubmissionBackup } from "../chat/chat-submissions";

export function ArchivedTopicBar({ topicTitle, connected, onRestore }: { topicTitle: string; connected: boolean; onRestore: () => Promise<void> | void }) {
  const { t } = useI18n();
  const { run, busy } = useAsyncAction(async () => { if (connected) await onRestore(); });
  return (
    <div className="flex items-center justify-between gap-3 rounded-2xl border border-border bg-surface px-4 py-3">
      <span role="status" className="text-sm text-muted">{t("此会话已归档，当前为只读", "This conversation is archived and read-only")}</span>
      <Button type="button" size="sm" variant="secondary" isDisabled={!connected || busy} isPending={busy} aria-label={t(`还原“${topicTitle}”`, `Restore “${topicTitle}”`)} onPress={() => void run()}>{t("还原会话", "Restore")}</Button>
    </div>
  );
}

const DangerBanner = ({ title, align = "items-center", action, children }: { title?: string; align?: string; action?: ReactNode; children: ReactNode }) => (
  <div className="shrink-0 px-4 pt-3">
    <StatusAlert status="danger" className={`flex ${align} gap-3 rounded-2xl p-3`} title={title} action={action}>{children}</StatusAlert>
  </div>
);

export function ConversationBanners(p: {
  settingsMode: boolean; projectedTicketId?: string; topBannerError: { desc: FriendlyErrorDescriptor } | null;
  orphanedSubmission?: PendingSubmissionBackup; failedTaskSubmission?: PendingSubmissionBackup;
  outboxReady: boolean; viewingHistory: boolean; onOpenModelSettings: () => void; onClearTopError: () => void;
  onRecoverOrphan: () => void; onRecoverTask: () => void; onRetryTask: () => void; onJumpToLatest: () => void;
}) {
  const { t } = useI18n();
  if (p.settingsMode) return null;
  return (
    <>
      {p.topBannerError && (
        <DangerBanner align="items-start" title={p.topBannerError.desc.title} action={(
          <div className="flex shrink-0 items-center gap-1.5">
            {p.topBannerError.desc.suggestModelSettings && <Button size="sm" variant="tertiary" onPress={p.onOpenModelSettings}>{t("模型设置", "Models")}</Button>}
            <Button size="sm" variant="ghost" onPress={p.onClearTopError}>{t("关闭", "Close")}</Button>
          </div>
        )}>{p.topBannerError.desc.hint}</DangerBanner>
      )}
      {p.orphanedSubmission && !p.projectedTicketId && (
        <DangerBanner action={<Button size="sm" variant="secondary" onPress={p.onRecoverOrphan}>{t("恢复到当前对话", "Restore to this chat")}</Button>}>
          <span className="block text-xs">{p.orphanedSubmission.error || t("原话题已不可用", "The original topic is unavailable")}</span>
          <p className="truncate text-sm">{p.orphanedSubmission.rawUserText || p.orphanedSubmission.draftAttachments[0]?.name}</p>
        </DangerBanner>
      )}
      {!p.topBannerError && p.failedTaskSubmission && (
        <DangerBanner action={(
          <div className="flex shrink-0 items-center gap-1.5">
            <Button size="sm" variant="ghost" onPress={p.onRecoverTask}>{t("编辑", "Edit")}</Button>
            {p.outboxReady && <Button size="sm" variant="primary" onPress={p.onRetryTask}>{t("重试发送", "Retry sending")}</Button>}
          </div>
        )}>{p.failedTaskSubmission.error || t("任务消息发送失败", "Could not send the task message")}</DangerBanner>
      )}
      {!p.projectedTicketId && p.viewingHistory && (
        <div className="kulo-history-location">
          <span className="kulo-history-location-label kulo-item-description"><KuloIcon name="search" size={16} />{t("正在查看历史消息", "Viewing historical messages")}</span>
          <Button size="sm" variant="secondary" onPress={p.onJumpToLatest}>{t("回到最新消息", "Jump to latest")}</Button>
        </div>
      )}
    </>
  );
}
