import { previewText } from "@kulo/protocol";
import { useState, type ReactNode } from "react";
import { Button, Chip, Dropdown, Label, Spinner } from "@heroui/react";
import type {
  ComputerPreviewSessionView, EnvNodeDescriptor, FriendlyErrorDescriptor, KuloLanguage,
  LiveContextState, PersonalBridgeAccountView, TicketCardView, TopicSummary,
} from "@kulo/protocol";
import { PersonalBotIdentityPopover } from "../personal-bots/personal-bot-identity-editor";
import { TaskStatus } from "../tasks/task-rail";
import { StatusAlert } from "../../components/ui-primitives";
import { KuloIcon } from "../../kulo-icon";
import { translate as t, useI18n } from "../../kulo-i18n";
import { useAsyncAction } from "../../lib/async-hooks";
import { useCollaboration } from "../collaboration/context";
import { disabledDirect } from "../collaboration/workspace-agents";
import type { ConversationDestination } from "../chat/conversation-files-button";
import type { PendingSubmissionBackup } from "../chat/reliable-outbox";
import { ChatTargetDeviceMenu } from "../chat/target-device-menu";
import { pageTitle, type SettingsPage } from "../settings/settings-pages";
import { settingsModuleTitle, type SettingsModuleId } from "../settings/settings-helpers";
import { TopicContextMenu } from "./topic-context-menu";

export function ArchivedTopicBar({ topicTitle, connected, onRestore }: { topicTitle: string; connected: boolean; onRestore: () => Promise<void> | void }) {
  useI18n();
  const { run, busy } = useAsyncAction(async () => {
    if (connected) await onRestore();
  });
  return (
    <div className="flex items-center justify-between gap-3 rounded-2xl border border-border bg-surface px-4 py-3">
      <span role="status" className="text-sm text-muted">{t("此会话已归档，当前为只读", "This conversation is archived and read-only")}</span>
      <Button type="button" size="sm" variant="secondary" isDisabled={!connected || busy} isPending={busy} aria-label={t(`还原“${topicTitle}”`, `Restore “${topicTitle}”`)} onPress={() => void run()}>{t("还原会话", "Restore")}</Button>
    </div>
  );
}

const DangerBanner = ({ title, action, children }: { title?: string; action?: ReactNode; children: ReactNode }) => (
  <div className="shrink-0 px-4 pt-3">
    <StatusAlert status="danger" title={title} action={action}>{children}</StatusAlert>
  </div>
);

export function ConversationBanners(p: {
  settingsMode: boolean; projectedTicketId?: string; topBannerError: { desc: FriendlyErrorDescriptor } | null;
  orphanedSubmission?: PendingSubmissionBackup; failedTaskSubmission?: PendingSubmissionBackup;
  outboxReady: boolean; viewingHistory: boolean; onOpenModelSettings: () => void; onClearTopError: () => void;
  onRecoverOrphan: () => void; onRecoverTask: () => void; onRetryTask: () => void; onJumpToLatest: () => void;
}) {
  useI18n();
  if (p.settingsMode) return null;
  return (
    <>
      {p.topBannerError && (
        <DangerBanner title={p.topBannerError.desc.title} action={(
          <>
            {p.topBannerError.desc.suggestModelSettings && <Button size="sm" variant="tertiary" onPress={p.onOpenModelSettings}>{t("模型设置", "Models")}</Button>}
            <Button size="sm" variant="ghost" onPress={p.onClearTopError}>{t("关闭", "Close")}</Button>
          </>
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
          <>
            <Button size="sm" variant="ghost" onPress={p.onRecoverTask}>{t("编辑", "Edit")}</Button>
            {p.outboxReady && <Button size="sm" variant="primary" onPress={p.onRetryTask}>{t("重试发送", "Retry sending")}</Button>}
          </>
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

export interface WorkbenchTitlebarProps {
  settingsMode: boolean; settingsModule: SettingsModuleId; settingsPage?: SettingsPage; language: KuloLanguage;
  projectedTicketId?: string; projectedCard?: TicketCardView; projectedTitle: string;
  onCloseProjection: () => void; activeTopicId: string; activeTopicTitle: string;
  activeTopic?: TopicSummary; locatingMessage: boolean; envs: EnvNodeDescriptor[];
  selectedTargetDeviceId: string; targetDeviceSaving?: boolean; connected: boolean;
  liveBusy: boolean; liveContext?: LiveContextState; isMainBrain?: boolean;
  onTopicArchived?: (id: string) => void; hasMessages?: boolean; hasPendingOutbox?: boolean; longTermMemoryActive?: boolean;
  topics?: TopicSummary[]; historyOpen?: boolean;
  onSelectTargetDevice: (deviceId: string) => void; onOpenConversationSearch: () => void;
  deliveryScope?: string; filesRevision: string; isLocalTopic: boolean;
  onNavigateConversation: (destination: ConversationDestination) => void;
  onPatchTopic: (topicId: string, patch: { pinned?: boolean; archived?: boolean }) => Promise<void> | void;
  activeTopicTaskCount: number; pendingResultCount?: number; rightExpanded: boolean; onToggleRightPanel: () => void;
  previewSessions: ComputerPreviewSessionView[]; selectedPreviewId?: string;
  onOpenPreviewModal: (sessionId: string) => void;
  personalBotTitle?: string;
  activePersonalBot?: PersonalBridgeAccountView | null;
  onUpdatePersonalBot?: (accountId: string, patch: { displayName?: string; avatarUrl?: string }) => Promise<unknown>;
  onOpenPersonalBotSettings?: () => void;
}

export function WorkbenchTitlebar(p: WorkbenchTitlebarProps) {
  const { settingsMode, projectedTicketId, projectedCard, activeTopic, activeTopicTaskCount, previewSessions, personalBotTitle, activePersonalBot } = p;
  const { agents, editAgent, editTopic } = useCollaboration();
  const group = activeTopic?.collaboration;
  const historyOnly = disabledDirect(activeTopic, agents);
  const direct = agents.find(a => a.topicId === p.activeTopicId);
  const parent = group?.kind === "item" && p.topics?.find(topic => topic.id === group.parentId);
  const [botEditOpen, setBotEditOpen] = useState(false);
  const inPersonalBot = !settingsMode && !projectedTicketId && Boolean(personalBotTitle);
  const inConv = !settingsMode && !projectedTicketId && !inPersonalBot;
  const pending = p.rightExpanded ? 0 : p.pendingResultCount ?? 0;
  const taskCountText = pending > 0
    ? t(`待查看 ${pending}`, `${pending} to review`)
    : t(`${activeTopicTaskCount} 个任务`, `${activeTopicTaskCount} ${activeTopicTaskCount === 1 ? "task" : "tasks"}`);
  const primaryPreview = !settingsMode && !p.rightExpanded && previewSessions.length > 0
    ? (previewSessions.find((item) => item.id === p.selectedPreviewId) ?? previewSessions[0]!) : undefined;

  return (
    <div className="kulo-workbench-header">
      {projectedTicketId && !settingsMode && (
        <Button size="sm" isIconOnly variant="ghost" className="kulo-window-control" aria-label={t("返回对话", "Back to chat")} onPress={p.onCloseProjection}><KuloIcon name="arrow-left" size={20} /></Button>
      )}
      <div className={projectedTicketId && !settingsMode ? "min-w-0 flex-1 kulo-task-heading" : "min-w-0 flex-1"}>
        <h1 className="kulo-page-title">
          {settingsMode ? (p.settingsPage ? pageTitle(p.settingsPage, p.language) : settingsModuleTitle(p.settingsModule, p.language))
            : projectedTicketId ? previewText(projectedCard?.title || p.projectedTitle || "") || t("任务详情", "Task details")
              : inPersonalBot ? personalBotTitle : <>{parent && <span className="font-normal text-muted">{parent.title} › </span>}{p.activeTopicTitle}</>}
        </h1>
        {projectedTicketId && projectedCard && !settingsMode && <TaskStatus {...projectedCard} />}
      </div>
      {inPersonalBot && activePersonalBot && p.onUpdatePersonalBot && (
        <PersonalBotIdentityPopover
          bot={activePersonalBot}
          connected={p.connected}
          open={botEditOpen}
          onOpenChange={setBotEditOpen}
          placement="bottom end"
          onSave={(patch) => p.onUpdatePersonalBot!(activePersonalBot.accountId, patch)}
          trigger={(
            <Button
              size="sm"
              isIconOnly
              variant="ghost"
              className="kulo-window-control"
              aria-label={t(`设置 ${personalBotTitle} 的图标和名称`, `Customize ${personalBotTitle} icon and name`)}
            >
              <KuloIcon name="edit" size={18} />
            </Button>
          )}
        />
      )}
      {inPersonalBot && p.onOpenPersonalBotSettings && (
        <Button size="sm" isIconOnly variant="ghost" className="kulo-window-control" aria-label={t("管理第三方 Personal Agent", "Manage Personal Agents")} onPress={p.onOpenPersonalBotSettings}>
          <KuloIcon name="settings" size={18} />
        </Button>
      )}
      {inConv && (
        <>
          {p.locatingMessage && <Spinner size="sm" aria-label={t("正在定位消息", "Locating message")} />}
          {!historyOnly && !activeTopic?.projectId && (
            <ChatTargetDeviceMenu envs={p.envs} selectedDeviceId={p.selectedTargetDeviceId} connected={p.connected} disabled={!p.connected || p.liveBusy || Boolean(p.targetDeviceSaving)} onSelect={p.onSelectTargetDevice} />
          )}
          <Button size="sm" isIconOnly variant="ghost" className="kulo-window-control" data-chat-history aria-expanded={p.historyOpen} aria-label={t("搜索聊天记录", "Search chat history")} onPress={p.onOpenConversationSearch}><KuloIcon name="search" size={18} /></Button>
          {!historyOnly && direct && <Button size="sm" isIconOnly variant="ghost" className="kulo-window-control" aria-label={t("Agent 设置", "Agent settings")} onPress={() => editAgent(direct.id)}><KuloIcon name="settings" size={18} /></Button>}
          {!historyOnly && <TopicContextMenu
            topicId={p.activeTopicId} conversationId={activeTopic?.conversationId} isMasterTopic={Boolean(activeTopic?.master || p.activeTopicId === "root")}
            isArchivedTopic={Boolean(activeTopic?.archived && !activeTopic?.master)} isLocalTopic={p.isLocalTopic} isMainBrain={Boolean(p.isMainBrain)}
            connected={p.connected} liveBusy={p.liveBusy} hasMessages={p.hasMessages ?? true} hasPendingOutbox={Boolean(p.hasPendingOutbox)}
            longTermMemoryActive={p.longTermMemoryActive} context={p.liveContext} onMainArchived={(res) => { if (res.archived) p.onTopicArchived?.("root"); }}
          />}
        </>
      )}
      {inConv && activeTopic && !activeTopic.master && !direct && group?.kind !== "direct" && (
        <Dropdown>
          <Button size="sm" isIconOnly variant="ghost" className="kulo-window-control" aria-label={t("话题操作", "Topic actions")}><KuloIcon name="more-vert" size={20} /></Button>
          <Dropdown.Popover placement="bottom end">
            <Dropdown.Menu aria-label={t("话题操作", "Topic actions")} onAction={(key) => {
              if (key === "edit") editTopic(activeTopic.id);
              else if (key === "item") editTopic(undefined, activeTopic.id);
              else if (key === "pin") void p.onPatchTopic(activeTopic.id, { pinned: !activeTopic.pinned });
              else if (key === "archive") void p.onPatchTopic(activeTopic.id, { archived: !activeTopic.archived });
            }}>
              {!p.isLocalTopic && !activeTopic.archived && <Dropdown.Item id="edit" textValue={t("话题设置", "Topic settings")}>
                <KuloIcon name="settings" size={16} /><Label>{group?.kind === "item" ? t("事项设置", "Item settings") : t("话题设置", "Topic settings")}</Label>
              </Dropdown.Item>}
              {group?.kind === "topic" && !activeTopic.archived && <Dropdown.Item id="item" textValue={t("新建事项", "New item")}>
                <KuloIcon name="add" size={16} /><Label>{t("新建事项", "New item")}</Label>
              </Dropdown.Item>}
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
      {inConv && (pending > 0 || activeTopicTaskCount > 0) && (p.rightExpanded ? (
        <Chip size="sm" variant="soft" color="accent" className="hidden sm:inline-flex">{taskCountText}</Chip>
      ) : (
        <Button type="button" size="sm" variant="secondary" className="kulo-window-control shrink-0" onPress={p.onToggleRightPanel}
          aria-label={pending > 0 ? t(`展开任务栏，有 ${pending} 项结果待查看`, `Open task panel, ${pending} to review`)
            : t(`展开任务栏，当前话题有 ${activeTopicTaskCount} 个进行中任务`, `Open task panel, ${activeTopicTaskCount} active ${activeTopicTaskCount === 1 ? "task" : "tasks"} in this topic`)}>{taskCountText}</Button>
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
