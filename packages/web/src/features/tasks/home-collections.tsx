import { useState } from "react";
import type { ProjectView } from "@kulo/protocol";
import { AppModal, StatusAlert } from "../../components/ui-primitives";
import { ConfirmDialog } from "../../components/confirm-dialog";
import type { KuloSettingsBoardProps } from "../../kulo-settings";
import { useI18n } from "../../kulo-i18n";
import { useCollaboration } from "../collaboration/context";
import { disabledDirect } from "../collaboration/workspace-agents";
import { ArchivedConversationsModule } from "../settings/archived-conversations-module";
import { ScheduledTasksModule } from "../settings/scheduled-tasks-module";
import { pageTitle, type HomeCollection } from "../settings/settings-pages";
import { isChatParticipant } from "../topics/topic-tree";
import { OngoingTasksDialog } from "./ongoing-tasks-panel";

export function HomeCollections(p: Omit<KuloSettingsBoardProps, "projects"> & {
  projects?: ProjectView[];
  refreshSignal?: object; onOpenTopic: (id: string) => void; onDeleteTopic: (id: string, stopTasks: boolean) => Promise<void>;
  collection?: HomeCollection; independentCount: number; onClose: () => void; onViewTasks: () => void;
}) {
  const { t, language } = useI18n();
  const { agents } = useCollaboration();
  const [busy, setBusy] = useState(false);
  const common = { connected: !!p.connected, loadError: p.snapshotError ?? null, onRefresh: p.onSnapshotRefresh };
  if (p.independentCount && !p.collection) {
    const n = p.independentCount;
    return <ConfirmDialog open title={t(`归档后，${n} 项计划仍会运行`, `${n} plan${n > 1 ? "s" : ""} will keep running`)}
      status="default" confirmLabel={t("查看计划", "View plans")} cancelLabel={t("知道了", "Got it")} isKeyboardDismissDisabled={false}
      onCancel={p.onClose} onConfirm={p.onViewTasks} />;
  }
  if (!p.collection) return null;
  const onOpen = (id: string) => { p.onClose(); p.onOpenTopic(id); };
  const title = pageTitle(p.collection, language);
  if (p.collection === "schedules" && p.connected) {
    const visible = (id: string) => {
      const topic = p.topics?.find(x => x.id === id);
      if (!topic || topic.archived || topic.archivedFromRoot || topic.deletedAt != null || disabledDirect(topic, agents)) return false;
      if (topic.projectId && !p.projects?.some(x => x.id === topic.projectId && x.deletedAt == null && !x.dataPolicy && !x.requiresAuthorization)) return false;
      return topic.collaboration?.kind !== "direct" || topic.master || agents.some(a => a.topicId === id && isChatParticipant(a));
    };
    const origin = (id: string) => {
      if (!p.topicsLoaded || !visible(id)) return;
      const parent = p.topics?.find(x => x.id === id)?.collaboration?.parentId;
      if (parent && !visible(parent)) return;
      return () => onOpen(id);
    };
    return <OngoingTasksDialog title={title} onClose={p.onClose} origin={origin} refreshSignal={p.refreshSignal} legacy={
      <ScheduledTasksModule {...common} tickets={p.tickets ?? []} loaded={!!p.ticketsLoaded} actions={p.scheduledTaskActions} />
    } />;
  }
  return (
    <AppModal open onClose={p.onClose} title={title} size="lg" busy={busy} bodyClassName="min-w-0">
      {!p.connected ? <StatusAlert status="warning">{t("与中枢连接已断开。重新连接后再查看。", "Reconnect to the hub to view these items.")}</StatusAlert>
        : <ArchivedConversationsModule {...common} loaded={!!p.topicsLoaded} topics={p.topics ?? []} projects={p.projects ?? []} onRestored={p.onTopicRestored}
            onOpen={onOpen} onDelete={p.onDeleteTopic} onBusyChange={setBusy} />}
    </AppModal>
  );
}
