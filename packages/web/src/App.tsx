/** Kulo SuperAgent shell with a single-column conversation (HeroUI v3). */
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Button, Spinner } from "@heroui/react";
import { formatSideQuestionInsertDraft, isMainBrainProviderId } from "@kulo/protocol";
import { ConfirmDialog } from "./components/confirm-dialog";
import { useKuloHubConnection } from "./kulo-api";
import { useKuloAppearance } from "./kulo-appearance";
import { useSyncChatDisplayToRoot } from "./features/chat/chat-display-preferences";
import { AttachmentLightbox, composerPlaceholder, KuloComposer } from "./kulo-composer";
import { translate as t, useI18n } from "./kulo-i18n";
import { KuloIcon } from "./kulo-icon";
import type { PendingSubmissionBackup } from "./features/chat/reliable-outbox";
import { HistoryCitationContext } from "./features/chat/memory-source";
import { ConversationMessageList } from "./features/chat/conversation-message-row";
import { ConversationOutline, ConversationScene, KuloTurnErrorCard, visibleTaskSubmissionStatus } from "./features/chat/conversation-scene";
import { listenAll } from "./features/chat/message-motion";
import { PreviewCommandProvider } from "./features/chat/modal-footer-composer";
import { useChatSubmission } from "./features/chat/use-chat-submission";
import { ClusterStatusBanner } from "./features/cluster/cluster-status-banner";
import { useClusterFailover } from "./features/cluster/use-cluster-failover";
import { useKuloNotifications } from "./features/notifications/use-kulo-notifications";
import { personalBotDisplayName } from "./features/personal-bots/personal-bot-catalog";
import { usePersonalBots } from "./features/personal-bots/use-personal-bots";
import { useConversationState } from "./features/shell/use-conversation-state";
import {
  errMsg, focusRef, readStoredPref, usePreviewCommandContextValue, useTicketProjection,
  useWorkbenchOverlays, useWorkbenchSettings, useWorkbenchShortcuts, writeStoredPref,
} from "./features/shell/use-workbench-state";
import { WorkbenchShell, type WindowSizeClass } from "./features/shell/workbench-shell";
import { ArchivedTopicBar, ConversationBanners, WorkbenchTitlebar } from "./features/shell/workbench-titlebar";
import { ShortcutSaveProvider, useShortcutSaveTrigger } from "./features/shortcuts/shortcuts";
import { taskComposerState, type TaskChatReturn } from "./features/tasks/task-model";
import { KuloTaskRail, useTaskRailClearAllHost } from "./features/tasks/task-rail";
import { conversationViewKey } from "./features/topics/topic-drafts";
import { CollaborationContext } from "./features/collaboration/context";
import { useWorkspaceCollaboration, useHistoryRail, workspaceComposerSetup } from "./features/collaboration/workspace";
import { ConversationHistoryPanel } from "./features/chat/conversation-history-panel";
import { TopicsSidebar } from "./features/topics/topics-sidebar";
import { useTopicActivity } from "./features/topics/use-topic-activity";
import { VoiceCallErrorBanner } from "./features/voice/voice-call-error-banner";
import { hasSidebarVoiceCall, VoiceShareBanner } from "./features/voice/voice-call-panel";
import { useVoiceWorkspace, VoiceProvider } from "./features/voice/voice-context";

const HomeCollections = lazy(() => import("./features/tasks/home-collections").then((m) => ({ default: m.HomeCollections })));
const KuloSettingsBoard = lazy(() => import("./kulo-settings").then((m) => ({ default: m.KuloSettingsBoard })));
const KuloSettingsRail = lazy(() => import("./features/settings/settings-rail").then((m) => ({ default: m.KuloSettingsRail })));
const KuloTaskProjection = lazy(() => import("./kulo-tasks").then((m) => ({ default: m.KuloTaskProjection })));
const KuloTaskReview = lazy(() => import("./kulo-tasks").then((m) => ({ default: m.KuloTaskReview })));
const PersonalBotChatView = lazy(() => import("./features/personal-bots/personal-bot-chat").then((m) => ({ default: m.PersonalBotChatView })));
const ComputerPreviewModal = lazy(() => import("./features/computer-preview/computer-preview").then((m) => ({ default: m.ComputerPreviewModal })));
const SideQuestionDrawer = lazy(() => import("./features/chat/side-question-drawer").then((m) => ({ default: m.SideQuestionDrawer })));
const ConversationSearchDialog = lazy(() => import("./features/chat/conversation-library").then((m) => ({ default: m.ConversationSearchDialog })));

const subWinSize = (cb: () => void) => listenAll([[window, "resize", cb]]);
const getWinSize = (): WindowSizeClass => window.innerWidth >= 1060 ? "expanded" : window.innerWidth >= 840 ? "medium" : "compact";
const CenterSpinner = ({ label, size = "lg" }: { label: string; size?: "sm" | "lg" }) => (
  <div className="flex flex-1 items-center justify-center"><Spinner size={size} aria-label={label} /></div>
);

function NavToggle({ expanded, onToggle }: { expanded: boolean; onToggle: () => void }) {
  useI18n();
  const voice = useVoiceWorkspace(), toCall = hasSidebarVoiceCall(voice?.call.call) && !expanded;
  const label = toCall ? t("展开通话卡片", "Expand call") : expanded ? t("收起导航", "Collapse navigation") : t("展开导航", "Expand navigation");
  return (
    <Button size="sm" isIconOnly variant="ghost" className="kulo-window-control" aria-label={label} aria-expanded={expanded} onPress={() => {
      if (toCall) voice?.call.expand();
      onToggle();
    }}>{toCall ? <KuloIcon name="phone" size={20} /> : <KuloIcon name="panel-left" size={20} />}</Button>
  );
}

export const App = () => <ShortcutSaveProvider><AppShell /></ShortcutSaveProvider>;

function AppShell() {
  const { resolved: resolvedTheme } = useKuloAppearance();
  useSyncChatDisplayToRoot(resolvedTheme);
  const { language } = useI18n();
  const saveActive = useShortcutSaveTrigger();
  const hub = useKuloHubConnection();
  const { connected, tickets, projects, envs, settings, deliveryScope } = hub;
  const failover = useClusterFailover({ connected, cluster: hub.cluster, onRoleChanged: hub.refreshSnapshot });
  const sizeClass = useSyncExternalStore<WindowSizeClass>(subWinSize, getWinSize, () => "expanded");
  const [collapsed, setCollapsed] = useState(() => ({ left: readStoredPref("kulo:left-collapsed", false), right: readStoredPref("kulo:right-collapsed", false) }));
  const [sheet, setSheet] = useState<"left" | "right" | undefined>();
  const [searchQuery, setSearchQuery] = useState("");
  const [settingsMode, setSettingsMode] = useState(false);
  const [settingsDirty, setSettingsDirty] = useState(false);
  const [pid, setPid] = useState<string | undefined>();
  const [activePersonalBotId, setActivePersonalBotId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const personalBots = usePersonalBots(connected);
  const activePersonalBot = activePersonalBotId ? personalBots.enabledBots.find((b) => b.accountId === activePersonalBotId) ?? null : null;

  const pidRef = useRef(pid);
  pidRef.current = pid;
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const chatScrollRef = useRef<HTMLDivElement>(null);
  const retScrollRef = useRef<TaskChatReturn | null>(null);
  const leaveToChat = useCallback(() => {
    setSettingsMode(false);
    setSettingsDirty(false);
    setPid(undefined);
    setActivePersonalBotId(null);
    setSheet(undefined);
  }, []);
  const openPersonalBot = useCallback((accountId: string) => {
    setSettingsMode(false);
    setSettingsDirty(false);
    setPid(undefined);
    setSheet(undefined);
    setActivePersonalBotId(accountId);
  }, []);

  const agentName = settings?.blocks.presentation.value.agentName ?? "Kulo";
  const assistant = hub.topics.find(topic => topic.id === hub.activeTopicId)?.assistant ?? settings?.blocks.model.value;
  const modelId = assistant?.mainBrain?.modelId || assistant?.defaultModel, providerId = assistant?.mainBrain?.provider || assistant?.defaultProvider;
  const sh = { sizeClass, settingsMode, setSettingsMode, settingsDirty, setSettingsDirty, setSheet, setProjectedTicketId: setPid, setActionError, leaveToChat };
  const ws = useWorkbenchSettings(hub, sh);
  const conv = useConversationState(hub, { ...sh, language, agentName, currentModelId: modelId, currentProviderId: providerId, actionError, projectedTicketId: pid, composerRef, chatScrollRef, returnChatScrollRef: retScrollRef }, ws);
  const s = conv.submissionSlice;
  const ml = conv.msgListProps;
  const proj = useTicketProjection(
    hub, { ...sh, projectedTicketId: pid, projectedTicketRef: pidRef, setCollapsed, chatScrollRef, returnChatScrollRef: retScrollRef, composerRef },
    { activeTopicId: s.activeTopicId, mainChatTitle: conv.mainTitle, draftKey: s.currentConversationDraftKey, topics: s.topics, pendingSubs: ml.pendingSubmissions, selectTopic: s.selectTopic },
    ws.runGuarded,
  );
  const topicActivity = useTopicActivity(hub, s.topics, s.activeTopicId, !settingsMode && !pid && !activePersonalBotId && !sheet && !s.viewingHistory && !conv.showToBottom && !conv.locating);
  useKuloNotifications({ subscribeNotification: hub.subscribeNotification, readChatRoutes: hub.readChatRoutes, agentName, onOpenTopic: conv.openFromNotify });

  const leftExpanded = sizeClass === "compact" ? sheet === "left" : !collapsed.left;
  const rightExpanded = sizeClass === "expanded" ? !(settingsMode ? ws.rightCollapsed : collapsed.right) : sheet === "right";
  const ov = useWorkbenchOverlays({ connected, deliveryScope, settingsMode, rightExpanded, sendWsWithAck: hub.sendWsWithAck });

  useEffect(() => {
    if ((sheet === "left" && sizeClass !== "compact") || (sheet === "right" && sizeClass === "expanded")) setSheet(undefined);
  }, [sheet, sizeClass, settingsMode]);
  useEffect(() => {
    writeStoredPref("kulo:left-collapsed", collapsed.left);
    writeStoredPref("kulo:right-collapsed", collapsed.right);
  }, [collapsed]);

  const togglePanel = (side: "left" | "right") => {
    if (side === "right" && settingsMode && sizeClass === "expanded") ws.setRightCollapsed((c) => !c);
    else if (side === "left" ? sizeClass !== "compact" : sizeClass === "expanded") setCollapsed((c) => ({ ...c, [side]: !c[side] }));
    else setSheet((c) => (c === side ? undefined : side));
  };
  const openCallPanel = () => {
    if (sizeClass === "compact") setSheet("left");
    else setCollapsed((c) => ({ ...c, left: false }));
  };

  const workspace = useWorkspaceCollaboration({ connected, settingsMode, scope: deliveryScope, topics: s.topics, activeTopicId: s.activeTopicId, envs, projects,
    settings, onSettingsUpdated: ws.acceptSettings, onTopicsChange: hub.setTopics, onProjectsChange: hub.setProjects, openTopic: conv.openTopic });
  const sub = useChatSubmission({ ...s, workspaceAgents: workspace.value.agents, onEdit: conv.composerProps.onDraftTextChange, projectedTicketId: pid, projectedTicketRef: pidRef, ticketById: proj.ticketById, inspectedTicket: hub.inspectedTicket, closeProjection: proj.close, clientId: ws.clientId });
  const rail = useHistoryRail(deliveryScope, !settingsMode && !pid && !activePersonalBotId, rightExpanded, () => togglePanel("right"));
  const [historyWidth, setHistoryWidth] = useState(410);
  const [taskTab, setTaskTab] = useState<"alerts" | "ongoing">("alerts");
  useEffect(() => { if (pid || ov.preview.state.selectedId) setTaskTab("alerts"); }, [pid, ov.preview.state.selectedId]);
  useWorkbenchShortcuts({
    ov, settingsMode, projectedTicketId: pid, topics: s.topics, live: ml.live, responseMessages: ml.responseMessages,
    runGuarded: ws.runGuarded, onCreateTopic: () => workspace.value.editTopic(), onEnterSettings: ws.enter, onExitSettings: ws.exit,
    onTogglePanel: togglePanel, onOpenChatTopic: conv.openTopic, onCloseProjection: proj.close, onAbortGeneration: conv.abort, onSaveActive: saveActive,
  });

  const activePreviewCmd = usePreviewCommandContextValue({ topicId: s.activeTopicId, conversationId: conv.convId, connected, topics: s.topics, onSendToTopic: sub.sendToFrozenTopic });
  const projPreviewCmd = usePreviewCommandContextValue({ ...proj.previewTarget, connected, topics: s.topics, onSendToTopic: sub.sendToFrozenTopic });

  const rowRef = useRef({ conv, s, sub });
  rowRef.current = { conv, s, sub };
  const rowHandlers = useMemo(() => ({
    onNavigateReply: (messageId: number) => rowRef.current.conv.navigate({ topicId: rowRef.current.s.activeTopicId, messageId }),
    onRetrySubmission: (target: PendingSubmissionBackup) =>
      void rowRef.current.sub.dispatchSubmissionWithAck(target).catch((e: unknown) => setActionError(errMsg(e, "无法恢复待发消息", "Could not restore the pending message"))),
    onEditSubmission: (target: PendingSubmissionBackup) => rowRef.current.conv.recoverSub(target),
    onResumePaused: () => rowRef.current.sub.resumeQueuedMessages(rowRef.current.s.activeTopicId),
    isEditingSubmission: (b: PendingSubmissionBackup) => rowRef.current.s.editingSubmissionRef.current.has(rowRef.current.conv.scopedKey(b.draftKey, b.outboxScope)),
  }), []);

  const sharedComposer = {
    ...conv.composerProps, onDraftTextChange: sub.onDraftTextChange, onTranscribeVoice: sub.transcribeVoice, onOpenCall: openCallPanel,
    ...workspaceComposerSetup(s.activeTopic, workspace.value, ws.firstChat, settings, ws.openModels), onConfigureVoice: ws.openVoice,
    onPreviewImage: ov.setLightbox, onSubmit: () => sub.submitMessage(), connected, canQueueMessages: hub.outboxReady, placeholder: composerPlaceholder(),
  };
  const clearAll = useTaskRailClearAllHost({
    tickets, activeTopicId: s.activeTopicId, topics: s.topics, mainChatTitle: conv.mainTitle,
    completedTaskDisplayHours: settings?.blocks.executor.value.completedTaskDisplayHours, projectedTicketId: pid, canQueueActions: hub.outboxReady, onArchiveTicket: proj.archive,
  });

  const mounted = useRef({ search: false, sq: false, preview: false }).current;
  if (ov.searchOpen) mounted.search = true;
  if (conv.sideQuestion.open) mounted.sq = true;
  if (ov.preview.state.expanded && ov.preview.state.sessions.length > 0) mounted.preview = true;

  const streamKey = conversationViewKey(s.activeTopicId, s.topicDrafts.draftTopicId(s.activeTopicId), conv.convId);
  const composerKey = conversationViewKey(s.activeTopicId, s.currentDraftKey, conv.convId);
  const rightLbl = settingsMode ? (rightExpanded ? t("收起设置对话", "Collapse settings chat") : t("展开设置对话", "Expand settings chat")) : (rightExpanded ? t("收起任务栏", "Collapse task panel") : t("展开任务栏", "Expand task panel"));
  const pendTaskText = proj.pendingSub ? visibleTaskSubmissionStatus(proj.pendingSub, connected, ml.deliveryStatusNow) : undefined;
  const openAllSearch = () => ov.openSearch("all");

  const centerNode = (
    <>
      <ClusterStatusBanner controller={failover} />
      {!leftExpanded && <VoiceShareBanner />}
      <VoiceCallErrorBanner connected={connected} onOpenCall={openCallPanel}
        onErrorShown={() => void (sizeClass === "compact" && setSheet((c) => (c === "left" ? undefined : c)))}
        onAfterDismiss={() => void (!settingsMode && !pid && focusRef(composerRef, true))} />
      <ConversationBanners
        settingsMode={settingsMode} projectedTicketId={pid} topBannerError={conv.topError} orphanedSubmission={conv.orphanSub}
        failedTaskSubmission={proj.failedSub} outboxReady={hub.outboxReady} viewingHistory={s.viewingHistory} onOpenModelSettings={ws.openModels}
        onClearTopError={() => {
          setActionError(null);
          hub.clearError();
        }}
        onRecoverOrphan={() => conv.recoverSub(conv.orphanSub!, s.currentDraftKey)}
        onRecoverTask={() => conv.recoverSub(proj.failedSub!)}
        onRetryTask={() => void sub.dispatchSubmissionWithAck(proj.failedSub!).catch((e: unknown) => setActionError(errMsg(e, "无法恢复待发指令", "Could not restore the pending instruction")))}
        onJumpToLatest={conv.toLatest}
      />
      {settingsMode ? (
        <Suspense fallback={<CenterSpinner label={t("加载设置", "Loading settings")} />}>
          <KuloSettingsBoard
            key={ws.epoch} {...ws.boardProps} topicId={s.activeTopicId} topics={s.topics} recentWorkSource={{ tickets, topics: s.topics, projects }}
            clusterStatus={failover.status} suppressHubOfflineAlert={failover.hasFailoverOffer}
            onPromoteCandidate={failover.requestPromote} onRequestHandover={failover.requestHandover}
            personalBots={personalBots} onOpenPersonalBot={openPersonalBot}
          />
        </Suspense>
      ) : pid ? (
        proj.projectionProps ? (
          <PreviewCommandProvider value={projPreviewCmd}>
            <Suspense fallback={<CenterSpinner label={t("加载任务详情", "Loading task details")} />}>
              <KuloTaskProjection key={pid} {...proj.projectionProps} onPreviewImage={ov.setLightbox} onReply={ml.onReply} />
            </Suspense>
            <div className="mx-auto flex w-full max-w-[880px] shrink-0 flex-col gap-2 px-4 pb-4 pt-2">
              <div className="inline-flex w-fit max-w-full items-center gap-1.5 rounded-full border border-border bg-surface-secondary px-3 py-1 text-xs text-muted">
                <span className="truncate">{t("关于：", "About: ")}{proj.aboutTitle}</span>
                <Button isIconOnly size="sm" variant="ghost" className="kulo-projection-close" aria-label={t("返回对话", "Back to chat")} onPress={proj.close}><KuloIcon name="close" size={12} /></Button>
              </div>
              {proj.pendingSub && pendTaskText && (
                <div className="flex min-w-0 items-center gap-2 text-xs text-muted" role="status"><span>{pendTaskText}</span><span className="truncate">{proj.pendingSub.rawUserText}</span></div>
              )}
              <KuloComposer {...sharedComposer} {...taskComposerState(proj.card)} conversationKey={`${s.activeTopicId}:ticket:${pid}`} voiceCallTarget={proj.voiceTarget} />
            </div>
          </PreviewCommandProvider>
        ) : (
          <Suspense fallback={<CenterSpinner label={t("加载任务详情", "Loading task details")} />}>
            <KuloTaskReview key={pid} view={proj.reviewView} onClose={proj.close} onRetry={proj.retry} />
          </Suspense>
        )
      ) : activePersonalBot ? (
        <Suspense fallback={<CenterSpinner label={t("加载对话", "Loading conversation")} />}>
          <PersonalBotChatView
            bot={activePersonalBot}
            connected={connected} viewingConversation={!sheet}
            onMarkRead={personalBots.markRead}
            onOpenSettings={() => ws.selectPage("roles")}
            onPreviewImage={ov.setLightbox}
            onHandOffToKulo={(prompt) => {
              setActivePersonalBotId(null);
              conv.openTopic(s.topics.find((i) => i.master)?.id ?? "root");
              conv.setCurrentDraft(prompt);
              focusRef(composerRef);
            }}
          />
        </Suspense>
      ) : (
        <PreviewCommandProvider value={workspace.historyOnly ? null : activePreviewCmd}>
          <ConversationScene
            conversationKey={composerKey}
            empty={!workspace.historyOnly && !conv.messages.length && !ml.live.busy && !conv.runFailure && !conv.canLoadHistory && !hub.historyLoading}
            ready={Boolean(conv.localTopics.selected) || Boolean(s.viewingHistory) || hub.conversationLoaded || conv.messages.length > 0}
            onChooseRecommendation={(task) => { conv.setCurrentDraft(task.prompt); focusRef(composerRef); }}
            transcript={(
              <div className="kulo-chat-stage" data-has-outline={conv.turns.length > 1 || undefined}>
                <div
                  ref={chatScrollRef} className="mc-chat-scroll flex-1 overflow-y-auto px-4 py-4" onScroll={conv.onScroll}
                  onScrollEnd={() => {
                    conv.chatNavRef.current = false;
                    conv.scrollLatestRef.current = false;
                    conv.onScroll();
                  }}
                  onWheel={() => void (conv.chatNavRef.current = false)}
                  onTouchStart={() => void (conv.chatNavRef.current = false)}
                >
                  <div key={streamKey} className="kulo-conversation-stream">
                    {conv.canLoadHistory && (
                      <Button variant="ghost" size="sm" className="self-center" isDisabled={hub.historyLoading || conv.winLoading} onPress={conv.loadEarlier}>
                        {hub.historyLoading || conv.winLoading ? t("加载中…", "Loading…") : t("更早的消息", "Earlier messages")}
                      </Button>
                    )}
                    <HistoryCitationContext.Provider value={{ topicId: s.activeTopicId, navigate: conv.navigate, input: composerRef }}>
                      <ConversationMessageList {...ml} readOnly={!!workspace.historyOnly} topic={s.activeTopic} {...rowHandlers} resumingQueuedTopic={sub.resumingQueuedTopic} onPreviewImage={ov.setLightbox} />
                    </HistoryCitationContext.Provider>
                    {conv.runFailure && !workspace.historyOnly && (
                      <KuloTurnErrorCard descriptor={conv.runFailure.desc} modelId={modelId} retrying={conv.retryingTurn}
                        onRetry={() => void conv.retryTurn()} onOpenModelSettings={ws.openModels} onDismiss={() => conv.dismissFailure(conv.runFailure!.key)} />
                    )}
                  </div>
                </div>
                <ConversationOutline key={streamKey} turns={conv.turns} topicId={s.activeTopicId} scrollRef={chatScrollRef} onNavigate={() => {
                  conv.chatNavRef.current = true;
                  s.nearBottomRef.current = false;
                }} />
              </div>
            )}
            composer={(
              <>
                {conv.showToBottom && !s.viewingHistory && (
                  <Button isIconOnly variant="secondary" size="sm" className="kulo-jump-to-latest absolute -top-9 right-6" aria-label={t("回到最新消息", "Jump to latest")} onPress={conv.toLatest}><KuloIcon name="chevron-down" size={18} /></Button>
                )}
                {workspace.historyOnly ?? (s.activeTopic?.archived && !s.activeTopic.master ? (
                  <ArchivedTopicBar topicTitle={conv.activeTitle} connected={connected} onRestore={() => conv.patchTopic(s.activeTopic!.id, { archived: false })} />
                ) : (
                  <KuloComposer
                    {...sharedComposer} chatEfforts deviceJoin={s.deviceJoin} allowAttachments={!s.deviceJoin} conversationKey={composerKey}
                    voiceCallTarget={{ topicId: s.activeTopicId, title: conv.activeTitle, ...(s.activeTopic?.projectId ? { projectId: s.activeTopic.projectId } : {}) }}
                    onResolveVoiceCallTarget={conv.voiceTarget} onAbort={conv.abort} busy={ml.live.busy}
                  />
                ))}
              </>
            )}
          />
        </PreviewCommandProvider>
      )}
    </>
  );

  return (
    <VoiceProvider connected={connected} clientId={ws.clientId} incoming={hub.voiceSnapshot} agentName={agentName}
      ui={{ topicId: s.activeTopicId, projectId: s.activeTopic?.projectId, settings: settingsMode ? ws.page : undefined, model: modelId, client: providerId, task: pid ? { topicId: proj.card?.originTopicId, status: proj.card?.status } : undefined }}>
      <CollaborationContext.Provider value={workspace.value}><div className="mc-app">
        <WorkbenchShell
          settingsMode={settingsMode} sizeClass={sizeClass} leftCollapsed={collapsed.left}
          rightCollapsed={settingsMode ? ws.rightCollapsed : collapsed.right} sheet={sheet} onCloseSheet={() => setSheet(undefined)}
          leftLabel={settingsMode ? t("设置导航", "Settings navigation") : t("工作台导航", "Workspace navigation")}
          rightLabel={settingsMode ? t("设置对话", "Settings chat") : rail.history ? t("聊天记录", "Chat history") : t("提醒与任务", "Reminders and tasks")}
          leftControl={<NavToggle expanded={leftExpanded} onToggle={() => togglePanel("left")} />}
          titlebarContent={(
            <WorkbenchTitlebar
              settingsMode={settingsMode} settingsModule={ws.module} settingsPage={ws.page} language={language} projectedTicketId={pid}
              projectedCard={proj.card} projectedTitle={proj.title} onCloseProjection={proj.close}
              activeTopicId={s.activeTopicId} activeTopicTitle={conv.activeTitle} activeTopic={s.activeTopic}
              locatingMessage={conv.locating} envs={envs} selectedTargetDeviceId={conv.targetDevice.selectedTargetDeviceId}
              targetDeviceSaving={conv.targetDevice.savingTargetDevice} connected={connected} liveBusy={ml.live.busy} liveContext={ml.live.context}
              isMainBrain={isMainBrainProviderId(settings?.blocks.model.value.mainBrain?.provider)}
              hasMessages={conv.messages.length > 0 || conv.canLoadHistory} onTopicArchived={ws.onTopicArchived}
              hasPendingOutbox={hub.outboxRecords.some((r) => r.envelope.type === "chat.send" && r.envelope.topicId === s.activeTopicId && (r.state === "queued" || r.state === "sending"))}
              onSelectTargetDevice={conv.targetDevice.selectTargetDevice} onOpenConversationSearch={rail.openHistory} historyOpen={rail.history} topics={s.topics}
              deliveryScope={deliveryScope} filesRevision={`${hub.messages.at(-1)?.id ?? 0}:${hub.messages.length}`}
              isLocalTopic={Boolean(conv.localTopics.selected)} onNavigateConversation={conv.navigate}
              onPatchTopic={conv.patchTopic} activeTopicTaskCount={proj.topicTaskCount} pendingResultCount={proj.pendingResultCount} rightExpanded={rightExpanded && !rail.history && taskTab === "alerts"}
              onToggleRightPanel={() => { if (taskTab !== "alerts" && rightExpanded && !rail.history) setTaskTab("alerts"); else { setTaskTab("alerts"); rail.toggleTasks(); } }} previewSessions={ov.preview.state.sessions}
              selectedPreviewId={ov.preview.state.selectedId} onOpenPreviewModal={ov.openPreview}
              personalBotTitle={activePersonalBot ? personalBotDisplayName(activePersonalBot) : undefined}
              activePersonalBot={activePersonalBot}
              onUpdatePersonalBot={personalBots.updateBot}
              onOpenPersonalBotSettings={() => ws.selectPage("roles")}
            />
          )}
          rightHeaderActions={settingsMode || rail.history || taskTab === "ongoing" ? undefined : clearAll.headerAction}
          rightControl={<Button size="sm" isIconOnly variant="ghost" className="kulo-window-control" aria-label={settingsMode ? rightLbl : t("提醒与任务", "Reminders and tasks")} aria-expanded={rightExpanded && !rail.history} onPress={rail.toggleTasks}><KuloIcon name={settingsMode ? "panel-right" : "bell"} size={20} /></Button>}
          leftContent={(
            <TopicsSidebar
              agentName={agentName} connected={connected} terminalEntries={hub.terminalEntries} agentLive={hub.live}
              onAgentClick={() => { setActivePersonalBotId(null); conv.openTopic(s.topics.find((i) => i.master)?.id ?? "root"); }}
              personalBots={personalBots.enabledBots} activePersonalBotId={activePersonalBot?.accountId ?? null}
              onSelectPersonalBot={openPersonalBot} onUpdatePersonalBot={personalBots.updateBot}
              settingsMode={settingsMode} settingsModule={ws.module} settingsPage={ws.page} onSelectSettingsPage={ws.selectPage} onSelectSettingsModule={ws.selectModule}
              onEnterSettings={ws.enter} onExitSettings={ws.exit} topics={s.topics} projects={projects}
              onProjectsChange={hub.setProjects} onTopicsChange={hub.setTopics} activeTopicId={s.activeTopicId}
              activeProjectId={s.activeTopic?.projectId ?? undefined} projectedTicketId={pid} projectNavigation={proj.projectNav}
              onProjectNavigationHandled={proj.clearProjectNav} tickets={tickets} topicActivity={topicActivity} envs={envs}
              settings={settings} showProcess={hub.showProcess} onShowProcessChange={hub.setShowProcess}
              onSettingsUpdated={ws.acceptSettings} onCreateTopic={(projectId) => { setActivePersonalBotId(null); return conv.createTopic(projectId); }}
              onSelectTopic={(id) => { setActivePersonalBotId(null); conv.openTopic(id); }}
              onPatchTopic={conv.patchTopic} currentTopic={s.activeTopic} onChangeAssistant={conv.changeAssistant} onDeleteTopic={conv.deleteTopic} searchFocusRequest={0}
              onSearchConversations={openAllSearch} searchQuery={searchQuery} onSearchQueryChange={setSearchQuery} messagesCount={conv.messages.length}
            />
          )}
          centerContent={centerNode}
          rightContent={settingsMode ? (
            <Suspense fallback={<CenterSpinner size="sm" label={t("加载设置助手", "Loading settings assistant")} />}>
              <KuloSettingsRail {...ws.railProps} agentName={agentName} onProjectTicket={proj.project} />
            </Suspense>
          ) : rail.history ? <ConversationHistoryPanel topicId={s.activeTopicId} topics={s.topics} scopeKey={deliveryScope} onNavigate={conv.navigate}
            onClose={rail.closeHistory} isLocal={Boolean(conv.localTopics.selected)} revision={`${hub.messages.at(-1)?.id ?? 0}:${hub.messages.length}`} />
            : <KuloTaskRail {...proj.railProps} tab={taskTab} onTabChange={setTaskTab}
              ongoing={{ refreshSignal: ws.taskRefresh, actions: ws.boardProps.scheduledTaskActions, loadError: ws.boardProps.snapshotError, onRefresh: ws.boardProps.onSnapshotRefresh }} computerPreview={ov.previewBinding} {...clearAll.railProps} />}
          rightResize={settingsMode ? { width: ws.railWidth, onWidthChange: ws.setRailWidth, label: t("调整设置对话宽度", "Resize settings chat width") } : rail.history ? { width: historyWidth, onWidthChange: v => setHistoryWidth(v ?? 410), label: t("调整聊天记录宽度", "Resize chat history") } : undefined}
        />

        <Suspense fallback={null}>
          {ws.collectionProps && <HomeCollections key={deliveryScope} {...ws.boardProps} {...ws.collectionProps} refreshSignal={ws.taskRefresh} topics={s.topics} onOpenTopic={conv.openTopic} onDeleteTopic={conv.deleteTopic} />}
          {mounted.search && <ConversationSearchDialog isOpen={ov.searchOpen} onOpenChange={ov.setSearchOpen} topicId={s.activeTopicId}
            topics={s.topics} onUnarchive={id => conv.patchTopic(id, { archived: false })} scopeKey={deliveryScope} initialScope={ov.searchScope} scopeVersion={ov.searchVer} onNavigate={conv.navigate} />}
          {mounted.sq && !workspace.historyOnly && (
            <SideQuestionDrawer
              open={conv.sideQuestion.open} sideQuestion={conv.sideQuestion.sideQuestion} loading={conv.sideQuestion.loading}
              submitting={conv.sideQuestion.submitting} error={conv.sideQuestion.error} connected={connected}
              onSend={conv.sideQuestion.sendMessage} onClose={() => void conv.sideQuestion.closeAndDiscard()}
              onInsertToMainComposer={(text) => {
                conv.setCurrentDraft((cur) => formatSideQuestionInsertDraft(text, cur));
                conv.sideQuestion.hideDrawer();
                focusRef(composerRef);
              }}
            />
          )}
          {mounted.preview && <ComputerPreviewModal state={ov.preview.state} client={ov.preview.client} connected={connected} onStop={ov.stopPreview}
            activeTopicId={s.activeTopicId} activeConversationId={conv.convId} topics={s.topics} tickets={tickets} onSendToTopic={sub.sendToFrozenTopic} onSteerTicket={sub.steerFrozenTicket} />}
        </Suspense>
        <AttachmentLightbox image={ov.lightbox} onClose={ov.closeLightbox} />
        <ConfirmDialog
          open={ws.navGuard.needsConfirmation} title={t("放弃未保存的修改？", "Discard unsaved changes?")}
          description={t("当前设置页面存在尚未保存的草稿，离开后未保存的修改将会丢失。", "Leaving this page will discard your unsaved changes.")}
          confirmLabel={t("放弃修改并离开", "Discard and leave")} cancelLabel={t("继续编辑", "Keep editing")} status="warning"
          onCancel={ws.navGuard.cancel}
          onConfirm={() => {
            setSettingsDirty(false);
            ws.navGuard.discard();
          }}
        />
        {workspace.dialogs}
      </div></CollaborationContext.Provider>
    </VoiceProvider>
  );
}
