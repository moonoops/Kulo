import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, Popover, SearchField, Tabs } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { KuloApiError } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { ordinaryTopics, unfinishedTicket, type ProjectNavigationRequest, type UpdateProjectCollection } from "../projects/project-model";
import { ProjectsSidebar } from "../projects/projects-sidebar";
import { SETTINGS_MODULES, settingsModuleTitle, type SettingsModuleId } from "../settings/settings-helpers";
import { hasSidebarVoiceCall } from "../voice/voice-call-panel";
import { useVoiceWorkspace } from "../voice/voice-context";
import { AgentTerminal } from "./agent-terminal";
import type { AgentTerminalEntry } from "./agent-terminal-state";
import { ConversationModelSettings } from "./conversation-model-settings";
import { TopicRow, type TopicRowActivity } from "./topic-row";
import { UsageStatsPopover } from "./usage-stats-popover";
import { EMPTY_TOPIC_NOTIFICATIONS, indexTopicNotifications } from "./use-topic-activity";

const PROJECT_SEARCH_KEY = "kulo:projects:search";

function savedProjectSearch(): string {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(PROJECT_SEARCH_KEY) ?? "null");
    return saved && typeof saved === "object" && "query" in saved && typeof saved.query === "string" ? saved.query : "";
  } catch {
    return "";
  }
}

export interface TopicsSidebarProps {
  agentName: string; connected: boolean; terminalEntries: readonly AgentTerminalEntry[]; agentLive?: P.LiveStreamState;
  onAgentClick: () => void; settingsMode: boolean; settingsModule: SettingsModuleId;
  onSelectSettingsModule: (id: SettingsModuleId) => void; onEnterSettings: () => void; onExitSettings: () => void;
  topics: P.TopicSummary[]; projects: P.ProjectView[];
  onProjectsChange: UpdateProjectCollection<P.ProjectView>; onTopicsChange: UpdateProjectCollection<P.TopicSummary>;
  activeTopicId: string; activeProjectId?: string; projectedTicketId?: string;
  projectNavigation?: ProjectNavigationRequest; onProjectNavigationHandled?: () => void;
  tickets: P.TicketCardView[]; topicActivity?: Record<string, TopicRowActivity>;
  envs: P.EnvNodeDescriptor[]; settings: P.KuloSettingsView | null;
  showProcess: boolean; onShowProcessChange: (next: boolean) => void; onSettingsUpdated: (settings: P.KuloSettingsView) => void;
  onCreateTopic: (projectId?: string) => Promise<void>; onSelectTopic: (topicId: string) => void;
  onPatchTopic: (topicId: string, patch: { title?: string; pinned?: boolean; archived?: boolean }) => Promise<void>;
  onDeleteTopic: (topicId: string, stopTasks?: boolean) => Promise<void>;
  searchFocusRequest: number; searchQuery: string; onSearchQueryChange: (q: string) => void;
  onSearchConversations?: () => void; messagesCount: number;
}

export function TopicsSidebar(p: TopicsSidebarProps) {
  const { t, language } = useI18n();
  const voice = useVoiceWorkspace();
  const topicActivity = p.topicActivity ?? {};
  const sidebarRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const handledSearchFocus = useRef(0);
  const restoreTopicFocus = useRef<string | null | undefined>(undefined);

  const activeTopic = useMemo(() => p.topics.find((topic) => topic.id === p.activeTopicId), [p.topics, p.activeTopicId]);
  const activeProjectId = p.activeProjectId ?? activeTopic?.projectId ?? undefined;
  const [sideTab, setSideTab] = useState<"topics" | "projects">(() => (activeProjectId || p.projectNavigation ? "projects" : "topics"));
  const [selectedProjectId, setSelectedProjectId] = useState<string | undefined>(() => p.projectNavigation?.projectId ?? activeProjectId);
  const selectedProject = p.projects.find((proj) => proj.id === selectedProjectId && !proj.deletedAt);
  const [creatingProject, setCreatingProject] = useState(false);
  const [projectQuery, setProjectQuery] = useState(savedProjectSearch);
  const [searchOpen, setSearchOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<P.TopicSummary | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string>();
  const [deleteNeedsStop, setDeleteNeedsStop] = useState(false);

  const focusSurvivingTopic = (targetId: string | null) => {
    requestAnimationFrame(() => {
      const root = sidebarRef.current;
      if (!root || (document.activeElement && document.activeElement !== document.body && root.contains(document.activeElement))) return;
      const target = targetId
        ? [...root.querySelectorAll<HTMLElement>("[data-topic-id]")].find((row) => row.dataset.topicId === targetId)?.querySelector<HTMLButtonElement>(".kulo-topic-select")
        : null;
      (target ?? root.querySelector<HTMLButtonElement>(".kulo-navigation-create"))?.focus({ preventScroll: true });
    });
  };

  useEffect(() => {
    try { localStorage.setItem(PROJECT_SEARCH_KEY, JSON.stringify({ query: projectQuery })); } catch { /* ignore */ }
  }, [projectQuery]);
  useEffect(() => {
    if (p.searchFocusRequest !== handledSearchFocus.current && !p.settingsMode) setSearchOpen(true);
  }, [p.searchFocusRequest, p.settingsMode]);
  useEffect(() => {
    if (!searchOpen) return;
    const frame = requestAnimationFrame(() => {
      if (!searchInputRef.current) return;
      searchInputRef.current.focus();
      handledSearchFocus.current = p.searchFocusRequest;
    });
    return () => cancelAnimationFrame(frame);
  }, [searchOpen, p.searchFocusRequest, sideTab]);
  useEffect(() => {
    if (!activeProjectId) return;
    setSideTab("projects");
    setSelectedProjectId(activeProjectId);
  }, [p.activeTopicId, activeProjectId]);
  useEffect(() => {
    if (!p.projectNavigation) return;
    setSideTab("projects");
    setSelectedProjectId(p.projectNavigation.projectId);
  }, [p.projectNavigation]);

  const filteredTopics = useMemo(() => {
    const q = p.searchQuery.trim().toLowerCase();
    return ordinaryTopics(p.topics)
      .filter((topic) => !topic.archived && (!q || topic.title.toLowerCase().includes(q)))
      .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)));
  }, [p.topics, p.searchQuery]);

  const notificationsByTopic = useMemo(() => indexTopicNotifications(p.tickets), [p.tickets]);
  const deleteRequiresStop = Boolean(
    deleteTarget && (deleteNeedsStop || p.tickets.some((tk) => (tk.originTopicId ?? "root") === deleteTarget.id && unfinishedTicket(tk))),
  );

  const confirmDelete = async () => {
    if (!deleteTarget || deleting) return;
    const idx = filteredTopics.findIndex((topic) => topic.id === deleteTarget.id);
    const nextTopicId = idx >= 0 ? (filteredTopics[idx + 1]?.id ?? filteredTopics[idx - 1]?.id ?? null) : undefined;
    setDeleting(true);
    try {
      setDeleteError(undefined);
      await p.onDeleteTopic(deleteTarget.id, deleteRequiresStop);
      restoreTopicFocus.current = nextTopicId;
      setDeleteTarget(null);
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : t("删除会话失败", "Failed to delete conversation"));
      if (err instanceof KuloApiError && err.code === "topic_tasks_running") setDeleteNeedsStop(true);
    } finally {
      setDeleting(false);
    }
  };

  const patchTopicFromList = (topic: P.TopicSummary, patch: { title?: string; pinned?: boolean; archived?: boolean }) => {
    const activeRow = document.activeElement instanceof Element ? document.activeElement.closest<HTMLElement>("[data-topic-id]") : null;
    const restoreAfterArchive = Boolean(patch.archived) && activeRow?.dataset.topicId === topic.id;
    const idx = restoreAfterArchive ? filteredTopics.findIndex((item) => item.id === topic.id) : -1;
    const nextTopicId = idx >= 0 ? (filteredTopics[idx + 1]?.id ?? filteredTopics[idx - 1]?.id ?? null) : null;
    void p.onPatchTopic(topic.id, patch).then(() => { if (restoreAfterArchive) focusSurvivingTopic(nextTopicId); });
  };

  const rowCbs = useRef({ onSelectTopic: p.onSelectTopic, patchTopicFromList });
  rowCbs.current = { onSelectTopic: p.onSelectTopic, patchTopicFromList };
  const handleSelectTopic = useCallback((id: string) => rowCbs.current.onSelectTopic(id), []);
  const handlePatchTopic = useCallback((patch: { title?: string; pinned?: boolean; archived?: boolean }, topic: P.TopicSummary) => rowCbs.current.patchTopicFromList(topic, patch), []);
  const handleRequestDeleteTopic = useCallback((topic: P.TopicSummary) => {
    setDeleteError(undefined);
    setDeleteNeedsStop(false);
    setDeleteTarget(topic);
  }, []);

  const isTopics = sideTab === "topics";
  const createTopic = () => {
    if (!p.connected || (!isTopics && !selectedProject)) return;
    setSearchOpen(false);
    if (isTopics) p.onSearchQueryChange("");
    else setProjectQuery("");
    void p.onCreateTopic(isTopics ? undefined : selectedProject!.id);
  };

  const searchLabel = isTopics ? t("搜索话题", "Search topics") : t("搜索项目和会话", "Search projects and conversations");
  const activeQuery = isTopics ? p.searchQuery : projectQuery;
  const createLabel = !isTopics && selectedProject ? t(`在 ${selectedProject.name} 新建话题`, `New topic in ${selectedProject.name}`) : t("新建话题", "New topic");
  const manageDevices = () => {
    p.onSelectSettingsModule("machines");
    p.onEnterSettings();
  };
  const cancelDelete = () => {
    restoreTopicFocus.current = undefined;
    setDeleteTarget(null);
  };
  const finishDeleteClose = () => {
    const targetId = restoreTopicFocus.current;
    restoreTopicFocus.current = undefined;
    if (targetId !== undefined) focusSurvivingTopic(targetId);
  };

  return (
    <div ref={sidebarRef} className="kulo-sidebar flex h-full min-h-0 flex-col gap-2">
      {(!p.settingsMode || hasSidebarVoiceCall(voice?.call.call)) && (
        <div className="shrink-0">
          <AgentTerminal
            agentName={p.agentName} connected={p.connected} entries={p.terminalEntries} live={p.agentLive}
            activityScope={p.activeTopicId} tickets={p.tickets}
            mainChatSelected={!p.settingsMode && !p.projectedTicketId && Boolean(activeTopic?.master)}
            onAgentClick={p.onAgentClick} onOpenCallTopic={p.onSelectTopic}
            onCallClosed={p.settingsMode ? () => requestAnimationFrame(() => sidebarRef.current?.querySelector<HTMLButtonElement>('nav button[aria-current="page"]')?.focus({ preventScroll: true })) : undefined}
          />
        </div>
      )}

      {p.settingsMode ? (
        <div className="flex min-h-0 flex-1 flex-col gap-2">
          <Button variant="ghost" className="mb-3 justify-start gap-2 px-3 py-2 text-sm font-medium" onPress={p.onExitSettings}>
            <KuloIcon name="arrow-left" size={18} />
            {t("设置", "Settings")}
          </Button>
          <nav className="scrollbar flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto" aria-label={t("设置模块", "Settings sections")}>
            {SETTINGS_MODULES.map((item) => {
              const sel = p.settingsModule === item.id;
              return (
                <button
                  key={item.id} type="button" aria-current={sel ? "page" : undefined} onClick={() => p.onSelectSettingsModule(item.id)}
                  className={`kulo-settings-navigation-item flex w-full cursor-pointer items-center gap-3 rounded-xl border-0 px-3 text-left text-sm transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus ${sel ? "bg-default font-medium text-default-foreground" : "bg-transparent text-foreground hover:bg-surface-secondary"}`}
                >
                  <KuloIcon name={item.icon} filled={sel} size={20} />
                  <span>{settingsModuleTitle(item.id, language)}</span>
                </button>
              );
            })}
          </nav>
        </div>
      ) : (
        <>
          <Tabs data-kulo-sidebar-tabs variant="secondary" selectedKey={sideTab} onSelectionChange={(key) => setSideTab(key as "topics" | "projects")} className="flex min-h-0 flex-1 flex-col gap-2">
            <Tabs.ListContainer className="kulo-navigation-tabs-container w-full max-w-full min-w-0 shrink-0">
              <Tabs.List aria-label={t("导航", "Navigation")} className="kulo-navigation-tabs w-full">
                <Tabs.Tab id="topics" className="kulo-navigation-tab w-0 min-w-0 flex-1 whitespace-nowrap gap-2">
                  <KuloIcon name="forum" size={16} />{t("话题", "Topics")}<Tabs.Indicator className="kulo-navigation-tab-indicator" />
                </Tabs.Tab>
                <Tabs.Tab id="projects" className="kulo-navigation-tab w-0 min-w-0 flex-1 whitespace-nowrap gap-2">
                  <KuloIcon name="folder" size={16} />{t("项目", "Projects")}<Tabs.Indicator className="kulo-navigation-tab-indicator" />
                </Tabs.Tab>
              </Tabs.List>
            </Tabs.ListContainer>

            <Tabs.Panel id="topics" className="mt-0 flex min-h-0 flex-1 flex-col gap-2 p-0">
              <nav className="kulo-navigation-list scrollbar flex min-h-0 flex-1 flex-col overflow-y-auto" aria-label={t("话题列表", "Topics")}>
                {filteredTopics.map((topic) => {
                  const counts = notificationsByTopic.get(topic.id) ?? EMPTY_TOPIC_NOTIFICATIONS;
                  return (
                    <TopicRow
                      key={topic.id} topic={topic} selected={topic.id === p.activeTopicId && !p.projectedTicketId}
                      attentionCount={counts.attentionCount} failureCount={counts.failureCount} activity={topicActivity[topic.id]}
                      onSelect={handleSelectTopic} onPatch={handlePatchTopic} onRequestDelete={handleRequestDeleteTopic}
                    />
                  );
                })}
                {filteredTopics.length === 0 && (
                  <p className="px-2 py-6 text-center text-sm text-muted">
                    {p.searchQuery.trim() ? t("没有匹配的话题", "No matching topics") : t("暂无话题", "No topics yet")}
                  </p>
                )}
              </nav>
            </Tabs.Panel>

            <Tabs.Panel id="projects" shouldForceMount className="mt-0 flex min-h-0 flex-1 flex-col gap-2 p-0 data-[inert=true]:hidden">
              {!isTopics ? (
                <ProjectsSidebar
                  projects={p.projects} topics={p.topics} tickets={p.tickets} topicActivity={topicActivity} envs={p.envs} connected={p.connected}
                  creating={creatingProject} onCreatingChange={setCreatingProject} selectedProjectId={selectedProjectId} onSelectedProjectChange={setSelectedProjectId}
                  query={projectQuery} onQueryChange={setProjectQuery} activeTopicId={p.activeTopicId} projectedTicketId={p.projectedTicketId}
                  onCreateTopic={p.onCreateTopic} onSelectTopic={p.onSelectTopic} projectNavigation={p.projectNavigation} onProjectNavigationHandled={p.onProjectNavigationHandled}
                  onPatchTopic={p.onPatchTopic} onRequestDeleteTopic={handleRequestDeleteTopic} onProjectsChange={p.onProjectsChange} onTopicsChange={p.onTopicsChange}
                  onManageDevices={manageDevices}
                />
              ) : null}
            </Tabs.Panel>
          </Tabs>

          <footer className="kulo-navigation-footer flex shrink-0 flex-col gap-2 pt-2">
            <div className="flex min-w-0 items-center gap-2">
              <Button size="sm" variant="ghost" className="kulo-navigation-footer-action kulo-navigation-create min-w-0 flex-1 justify-start gap-2 px-3" aria-label={createLabel} isDisabled={!p.connected || (!isTopics && !selectedProject)} onPress={createTopic}>
                <KuloIcon name="add" size={16} />{t("新建话题", "New topic")}
              </Button>
              {isTopics && p.onSearchConversations ? (
                <Button size="sm" isIconOnly variant="ghost" className="kulo-navigation-search-trigger shrink-0" aria-label={t("搜索对话正文", "Search conversation messages")} onPress={p.onSearchConversations}>
                  <KuloIcon name="search" size={16} />
                </Button>
              ) : (
                <Popover isOpen={searchOpen} onOpenChange={setSearchOpen}>
                  <Button size="sm" isIconOnly variant={activeQuery.trim() ? "secondary" : "ghost"} className="kulo-navigation-search-trigger shrink-0" aria-label={searchLabel}>
                    <KuloIcon name="search" size={16} />
                  </Button>
                  <Popover.Content placement="top end" className="w-72 max-w-[calc(100vw-2rem)]">
                    <Popover.Dialog aria-label={searchLabel}>
                      <SearchField key={sideTab} variant="secondary" className="kulo-navigation-search" aria-label={searchLabel} value={activeQuery} onChange={isTopics ? p.onSearchQueryChange : setProjectQuery} fullWidth>
                        <SearchField.Group>
                          <SearchField.SearchIcon />
                          <SearchField.Input ref={searchInputRef} autoFocus placeholder={isTopics ? t("搜索话题…", "Search topics…") : t("搜索项目和会话…", "Search projects and conversations…")} />
                          <SearchField.ClearButton aria-label={isTopics ? t("清空话题搜索", "Clear topic search") : t("清空项目搜索", "Clear project search")} />
                        </SearchField.Group>
                      </SearchField>
                    </Popover.Dialog>
                  </Popover.Content>
                </Popover>
              )}
            </div>
            <div className="flex items-center justify-between gap-2">
              <Button size="sm" variant="ghost" className="kulo-navigation-footer-action min-w-0 justify-start gap-2 px-3" onPress={p.onEnterSettings}>
                <KuloIcon name="settings" size={16} />{t("设置", "Settings")}
              </Button>
              <div className="flex items-center gap-1">
                <ConversationModelSettings settings={p.settings} onSettingsUpdated={p.onSettingsUpdated} showProcess={p.showProcess} onShowProcessChange={p.onShowProcessChange} />
                <UsageStatsPopover settings={p.settings} envs={p.envs} messagesCount={p.messagesCount} />
              </div>
            </div>
          </footer>
        </>
      )}

      <ConfirmDialog
        open={Boolean(deleteTarget)} title={t("删除会话？", "Delete conversation?")}
        description={deleteTarget ? (
          <div className="flex flex-col gap-2">
            <span>
              {t(`删除「${deleteTarget.title || "新对话"}」。`, `Delete “${deleteTarget.title || "New conversation"}”. `)}
              {deleteRequiresStop ? t("关联的未结束任务将取消。", "Unfinished tasks will be cancelled.") : ""}
            </span>
            {deleteError && <span role="alert" className="text-danger">{deleteError}</span>}
          </div>
        ) : undefined}
        confirmLabel={deleteRequiresStop ? t("停止任务并删除", "Stop tasks and delete") : t("删除会话", "Delete conversation")}
        status="danger" isPending={deleting} onCancel={cancelDelete} onConfirm={() => void confirmDelete()} onCloseComplete={finishDeleteClose}
      />
    </div>
  );
}
