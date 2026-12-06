import { Button, Chip, Dropdown, Label, Spinner } from "@heroui/react";
import type { ComputerPreviewSessionView, EnvNodeDescriptor, KuloLanguage, LiveContextState, TicketCardView, TopicSummary } from "@kulo/protocol";
import { TaskStatus } from "../../components/task-badges";
import { KuloIcon } from "../../kulo-icon";
import { translate as t } from "../../kulo-i18n";
import { ConversationFilesButton, type ConversationDestination } from "../chat/conversation-files-button";
import { ChatTargetDeviceMenu } from "../chat/target-device-menu";
import { settingsModuleTitle, type SettingsModuleId } from "../settings/settings-helpers";
import { TopicContextMenu } from "./topic-context-menu";

export interface WorkbenchTitlebarProps {
  settingsMode: boolean; settingsModule: SettingsModuleId; language: KuloLanguage;
  projectedTicketId?: string; projectedCard?: TicketCardView; projectedTitle: string;
  onCloseProjection: () => void; activeTopicId: string; activeTopicTitle: string;
  activeTopic?: TopicSummary; locatingMessage: boolean; envs: EnvNodeDescriptor[];
  selectedTargetDeviceId: string; targetDeviceSaving?: boolean; connected: boolean;
  liveBusy: boolean; liveContext?: LiveContextState; isMainBrain?: boolean;
  hasMessages?: boolean; hasPendingOutbox?: boolean; longTermMemoryActive?: boolean;
  onSelectTargetDevice: (deviceId: string) => void; onOpenConversationSearch: () => void;
  deliveryScope?: string; filesRevision: string; isLocalTopic: boolean;
  onNavigateConversation: (destination: ConversationDestination) => void;
  onPatchTopic: (topicId: string, patch: { pinned?: boolean; archived?: boolean }) => Promise<void> | void;
  activeTopicTaskCount: number; rightExpanded: boolean; onToggleRightPanel: () => void;
  previewSessions: ComputerPreviewSessionView[]; selectedPreviewId?: string;
  onOpenPreviewModal: (sessionId: string) => void;
}

export function WorkbenchTitlebar(p: WorkbenchTitlebarProps) {
  const { settingsMode, projectedTicketId, projectedCard, activeTopic, activeTopicTaskCount, previewSessions } = p;
  const inConv = !settingsMode && !projectedTicketId;
  const taskCountText = t(`${activeTopicTaskCount} 个任务`, `${activeTopicTaskCount} ${activeTopicTaskCount === 1 ? "task" : "tasks"}`);
  const primaryPreview = !settingsMode && !p.rightExpanded && previewSessions.length > 0
    ? (previewSessions.find((item) => item.id === p.selectedPreviewId) ?? previewSessions[0]!) : undefined;

  return (
    <div className="kulo-workbench-header">
      {projectedTicketId && !settingsMode && (
        <Button size="sm" isIconOnly variant="ghost" className="kulo-window-control" aria-label={t("返回对话", "Back to chat")} onPress={p.onCloseProjection}><KuloIcon name="arrow-left" size={20} /></Button>
      )}
      <div className={projectedTicketId && !settingsMode ? "min-w-0 flex-1 kulo-task-heading" : "min-w-0 flex-1"}>
        <h1 className="kulo-page-title">
          {settingsMode ? settingsModuleTitle(p.settingsModule, p.language)
            : projectedTicketId ? projectedCard?.title || p.projectedTitle || t("任务详情", "Task details") : p.activeTopicTitle}
        </h1>
        {projectedTicketId && projectedCard && !settingsMode && <TaskStatus {...projectedCard} />}
      </div>
      {inConv && (
        <>
          {p.locatingMessage && <Spinner size="sm" aria-label={t("正在定位消息", "Locating message")} />}
          {!activeTopic?.projectId && (
            <ChatTargetDeviceMenu envs={p.envs} selectedDeviceId={p.selectedTargetDeviceId} connected={p.connected} disabled={!p.connected || p.liveBusy || Boolean(p.targetDeviceSaving)} onSelect={p.onSelectTargetDevice} />
          )}
          <Button size="sm" isIconOnly variant="ghost" className="kulo-window-control" aria-label={t("搜索对话正文", "Search conversation messages")} onPress={p.onOpenConversationSearch}><KuloIcon name="search" size={18} /></Button>
          <ConversationFilesButton topicId={p.activeTopicId} scopeKey={`${p.deliveryScope ?? ""}:${activeTopic?.conversationId ?? ""}`} revision={p.filesRevision} isLocal={p.isLocalTopic} onNavigate={p.onNavigateConversation} />
          <TopicContextMenu
            topicId={p.activeTopicId} conversationId={activeTopic?.conversationId} isMasterTopic={Boolean(activeTopic?.master || p.activeTopicId === "root")}
            isArchivedTopic={Boolean(activeTopic?.archived && !activeTopic?.master)} isLocalTopic={p.isLocalTopic} isMainBrain={Boolean(p.isMainBrain)}
            connected={p.connected} liveBusy={p.liveBusy} hasMessages={p.hasMessages ?? true} hasPendingOutbox={Boolean(p.hasPendingOutbox)}
            longTermMemoryActive={p.longTermMemoryActive} context={p.liveContext}
          />
        </>
      )}
      {inConv && activeTopic && !activeTopic.master && (
        <Dropdown>
          <Button size="sm" isIconOnly variant="ghost" className="kulo-window-control" aria-label={t("话题操作", "Topic actions")}><KuloIcon name="more-vert" size={20} /></Button>
          <Dropdown.Popover placement="bottom end">
            <Dropdown.Menu aria-label={t("话题操作", "Topic actions")} onAction={(key) => {
              if (key === "pin") void p.onPatchTopic(activeTopic.id, { pinned: !activeTopic.pinned });
              else if (key === "archive") void p.onPatchTopic(activeTopic.id, { archived: !activeTopic.archived });
            }}>
              <Dropdown.Item id="pin" textValue={activeTopic.pinned ? t("取消置顶", "Unpin") : t("置顶话题", "Pin topic")}>
                <KuloIcon name="pin" size={16} /><Label>{activeTopic.pinned ? t("取消置顶", "Unpin") : t("置顶话题", "Pin topic")}</Label>
              </Dropdown.Item>
              <Dropdown.Item id="archive" textValue={activeTopic.archived ? t("恢复话题", "Restore topic") : t("归档话题", "Archive topic")}>
                <KuloIcon name={activeTopic.archived ? "unarchive" : "archive"} size={16} /><Label>{activeTopic.archived ? t("恢复话题", "Restore topic") : t("归档话题", "Archive topic")}</Label>
              </Dropdown.Item>
            </Dropdown.Menu>
          </Dropdown.Popover>
        </Dropdown>
      )}
      {inConv && activeTopicTaskCount > 0 && (p.rightExpanded ? (
        <Chip size="sm" variant="soft" color="accent" className="hidden sm:inline-flex">{taskCountText}</Chip>
      ) : (
        <Button type="button" size="sm" variant="secondary" className="kulo-window-control shrink-0" onPress={p.onToggleRightPanel}
          aria-label={t(`展开任务栏，当前话题有 ${activeTopicTaskCount} 个进行中任务`, `Open task panel, ${activeTopicTaskCount} active ${activeTopicTaskCount === 1 ? "task" : "tasks"} in this topic`)}>{taskCountText}</Button>
      ))}
      {primaryPreview && (
        <Button type="button" size="sm" variant="secondary" className="kulo-window-control kulo-preview-titlebar-trigger"
          aria-label={t(`查看实时画面：${primaryPreview.title}`, `View live preview: ${primaryPreview.title}`)} onPress={() => p.onOpenPreviewModal(primaryPreview.id)}>
          <KuloIcon name={primaryPreview.tool === "browser" ? "video" : "image"} size={14} />
          <span className="hidden sm:inline">{previewSessions.length > 1 ? t(`实时画面 (${previewSessions.length})`, `Live view (${previewSessions.length})`) : t("实时画面", "Live view")}</span>
        </Button>
      )}
    </div>
  );
}
