import { useState } from "react";
import { AppModal, StatusAlert } from "../../components/ui-primitives";
import { ConfirmDialog } from "../../components/confirm-dialog";
import type { KuloSettingsBoardProps } from "../../kulo-settings";
import { useI18n } from "../../kulo-i18n";
import { ArchivedConversationsModule } from "../settings/archived-conversations-module";
import { ScheduledTasksModule } from "../settings/scheduled-tasks-module";
import { pageTitle, type HomeCollection } from "../settings/settings-pages";
import { OngoingTasksPanel } from "./ongoing-tasks-panel";

export function HomeCollections(p: KuloSettingsBoardProps & {
  refreshSignal?: object; onOpenTopic: (id: string) => void; onDeleteTopic: (id: string, stopTasks: boolean) => Promise<void>;
  collection?: HomeCollection; independentCount: number; onClose: () => void; onViewTasks: () => void;
}) {
  const { t, language } = useI18n();
  const [busy, setBusy] = useState(false);
  const common = { connected: !!p.connected, loadError: p.snapshotError ?? null, onRefresh: p.onSnapshotRefresh };
  if (p.independentCount && !p.collection) {
    const n = p.independentCount;
    return <ConfirmDialog open title={t(`归档后，${n} 项持续任务仍会运行`, `${n} ongoing task${n > 1 ? "s" : ""} will keep running`)}
      status="default" confirmLabel={t("查看任务", "View tasks")} cancelLabel={t("知道了", "Got it")} isKeyboardDismissDisabled={false}
      onCancel={p.onClose} onConfirm={p.onViewTasks} />;
  }
  if (!p.collection) return null;
  return (
    <AppModal open onClose={p.onClose} title={pageTitle(p.collection, language)} size="lg" busy={busy} bodyClassName="min-w-0">
      {!p.connected ? <StatusAlert status="warning">{t("与中枢连接已断开。重新连接后再查看。", "Reconnect to the hub to view these items.")}</StatusAlert>
        : p.collection === "archives"
          ? <ArchivedConversationsModule {...common} loaded={!!p.topicsLoaded} topics={p.topics ?? []} projects={p.projects ?? []} onRestored={p.onTopicRestored}
            onOpen={(id) => { p.onClose(); p.onOpenTopic(id); }} onDelete={p.onDeleteTopic} onBusyChange={setBusy} />
          : <OngoingTasksPanel refreshSignal={p.refreshSignal} onBusyChange={setBusy} legacy={
            <ScheduledTasksModule {...common} tickets={p.tickets ?? []} loaded={!!p.ticketsLoaded} actions={p.scheduledTaskActions} />
          } />}
    </AppModal>
  );
}
