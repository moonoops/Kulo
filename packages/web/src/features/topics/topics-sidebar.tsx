import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, Dropdown, Popover, SearchField, Separator } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { KuloApiError } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { useAsyncAction } from "../../lib/async-hooks";
import { useCollaboration } from "../collaboration/context";
import { unfinishedTicket, type SidebarSharedProps } from "../projects/project-model";
import { ProjectsSidebar } from "../projects/projects-sidebar";
import type { SettingsModuleId } from "../settings/settings-helpers";
import { SettingsNavigation } from "../settings/settings-navigation";
import { modulePage, SETTINGS_PAGES, type SettingsPage } from "../settings/settings-pages";
import { hasSidebarVoiceCall } from "../voice/voice-call-panel";
import { useVoiceWorkspace } from "../voice/voice-context";
import { PersonalBotSidebarList } from "../personal-bots/personal-bot-sidebar-list";
import { AgentTerminal } from "./agent-terminal";
import type { AgentTerminalEntry } from "./agent-terminal-state";
import { AgentNavigation, TopicTreeRow } from "./topic-navigation";
import { topicTree } from "./topic-tree";
import { DeleteConfirmDialog, ErrAlert, icon, navMenuItem, type TopicPatch } from "./topic-row";
import { UsageStatsPopover } from "./usage-stats-popover";
import { focusEl, indexTopicNotifications, isObj, raf, readStorage, writeStorage } from "./use-topic-activity";

const PROJ_SEARCH_KEY = "kulo:projects:search";
export interface TopicsSidebarProps extends SidebarSharedProps {
  agentName: string; terminalEntries: readonly AgentTerminalEntry[]; agentLive?: P.LiveStreamState;
  onAgentClick: () => void; settingsMode: boolean; settingsModule: SettingsModuleId; settingsPage?: SettingsPage; onSelectSettingsPage?: (id: SettingsPage) => void;
  onSelectSettingsModule: (id: SettingsModuleId) => void; onEnterSettings: () => void; onExitSettings: () => void;
  activeProjectId?: string; settings: P.KuloSettingsView | null;
  showProcess: boolean; onShowProcessChange: (next: boolean) => void; onSettingsUpdated: (settings: P.KuloSettingsView) => void;
  currentTopic?: P.TopicSummary; onChangeAssistant?: (topicId: string, change: P.TopicAssistantChange) => Promise<void>;
  onDeleteTopic: (topicId: string, stopTasks?: boolean) => Promise<void>;
  searchFocusRequest: number; searchQuery: string; onSearchQueryChange: (q: string) => void;
  onSearchConversations?: () => void; messagesCount: number;
  personalBots?: readonly P.PersonalBridgeAccountView[];
  activePersonalBotId?: string | null;
  onSelectPersonalBot?: (accountId: string) => void;
  onUpdatePersonalBot?: (accountId: string, patch: { displayName?: string; avatarUrl?: string }) => Promise<unknown>;
}

export function TopicsSidebar(p: TopicsSidebarProps) {
  const { t } = useI18n();
  const voice = useVoiceWorkspace();
  const { agents, editTopic, available, error, reload } = useCollaboration();
  const people = agents.filter((agent) => agent.id !== "kulo" && agent.systemRole !== "orchestrator" && agent.enabled !== false);
  const main = agents.find((agent) => agent.id === "kulo");
  const videoCall = voice?.call.call?.video;
  const navClass = `flex flex-1 flex-col gap-2 ${voice?.call.call?.live ? "min-h-32 pointer-coarse:min-h-40" : videoCall ? "min-h-40" : "min-h-0"}`;
  const {
    topics, projects, tickets, topicActivity: act = {}, connected: conn, settingsMode: inSet, searchQuery: sQ, activeTopicId: tid, projectedTicketId: ptid,
    searchFocusRequest: qReq, projectNavigation: nav, onSelectSettingsModule: onMod, onSearchQueryChange: onSQ, onEnterSettings: onSet,
  } = p;
  const sbRef = useRef<HTMLDivElement>(null);
  const qRef = useRef<HTMLInputElement>(null);
  const curTopic = topics.find((tp) => tp.id === tid);
  const activePid = p.activeProjectId ?? curTopic?.projectId ?? undefined;
  const [tab, setTab] = useState<"topics" | "projects">(() => (activePid || nav ? "projects" : "topics"));
  const [selPid, setSelPid] = useState<string | undefined>(() => nav?.projectId ?? activePid);
  const selProj = projects.find((pr) => pr.id === selPid && !pr.deletedAt && pr.dataPolicy === undefined);
  const [creating, setCreating] = useState(false);
  const [pQuery, setPQuery] = useState(() => ((s) => (isObj(s) && typeof s.query === "string" ? s.query : ""))(readStorage(PROJ_SEARCH_KEY)));
  const [qOpen, setQOpen] = useState(false);
  const [delTgt, setDelTgt] = useState<{ tp: P.TopicSummary; stop: boolean }>();

  const q = sQ.trim().toLowerCase();
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const onToggle = useCallback((id: string) => setCollapsed((current) => {
    const next = new Set(current);
    if (!next.delete(id)) next.add(id);
    return next;
  }), []);
  const parentId = curTopic?.collaboration?.parentId;
  useEffect(() => {
    if (!parentId) return;
    setCollapsed((current) => {
      if (!current.has(parentId)) return current;
      const next = new Set(current);
      next.delete(parentId);
      return next;
    });
  }, [tid, parentId]);
  const tree = useMemo(() => topicTree(topics, q, collapsed), [topics, q, collapsed]);
  const list = tree.map((entry) => entry.topic);
  const selectedId = ptid || p.activePersonalBotId ? "" : tid;
  const notices = useMemo(() => indexTopicNotifications(tickets), [tickets]);
  const nextId = (id: string) => {
    const i = list.findIndex((tp) => tp.id === id);
    return i >= 0 ? (list[i + 1]?.id ?? list[i - 1]?.id ?? null) : undefined;
  };
  const focusRow = (id: string | null) => raf(() => {
    const root = sbRef.current;
    if (!root || (document.activeElement && document.activeElement !== document.body && root.contains(document.activeElement))) return;
    const row = id ? [...root.querySelectorAll<HTMLElement>("[data-topic-id]")].find((x) => x.dataset.topicId === id) : undefined;
    focusEl(row?.querySelector(".kulo-topic-select") ?? root.querySelector(".kulo-navigation-create"));
  });
  const stop = !!(delTgt && (delTgt.stop || tickets.some((tk) => (tk.originTopicId ?? "root") === delTgt.tp.id && unfinishedTicket(tk))));
  const del = useAsyncAction(async (tp: P.TopicSummary, st: boolean) => {
    const next = nextId(tp.id);
    await p.onDeleteTopic(tp.id, st);
    r.refoc = next;
    setDelTgt(undefined);
  }, {
    fallbackError: t("删除会话失败", "Failed to delete conversation"),
    onError: (_m, err) => { if (err instanceof KuloApiError && err.code === "topic_tasks_running") setDelTgt((c) => (c ? { ...c, stop: true } : c)); },
  });
  const patchTp = (tp: P.TopicSummary, patch: TopicPatch) => {
    const row = document.activeElement instanceof Element ? document.activeElement.closest<HTMLElement>("[data-topic-id]") : null;
    const restore = !!patch.archived && row?.dataset.topicId === tp.id;
    const next = restore ? (nextId(tp.id) ?? null) : null;
    void p.onPatchTopic(tp.id, patch).then(() => { if (restore) focusRow(next); });
  };
  const r = useRef({ qReq: 0, refoc: undefined as string | null | undefined, sel: p.onSelectTopic, patch: patchTp, clr: del.clearError }).current;
  Object.assign(r, { sel: p.onSelectTopic, patch: patchTp, clr: del.clearError });
  const onSel = useCallback((id: string) => r.sel(id), []);
  const onPatch = useCallback((patch: TopicPatch, tp: P.TopicSummary) => r.patch(tp, patch), []);
  const onReqDel = useCallback((tp: P.TopicSummary) => {
    r.clr();
    setDelTgt({ tp, stop: false });
  }, []);
  const openProj = (id: string) => {
    setTab("projects");
    setSelPid(id);
  };
  useEffect(() => writeStorage(PROJ_SEARCH_KEY, { query: pQuery }), [pQuery]);
  useEffect(() => { if (qReq !== r.qReq && !inSet) setQOpen(true); }, [qReq, inSet]);
  useEffect(() => (qOpen ? raf(() => {
    if (!qRef.current) return;
    qRef.current.focus();
    r.qReq = qReq;
  }) : undefined), [qOpen, qReq, tab]);
  useEffect(() => { if (activePid) openProj(activePid); else if (!nav) setTab("topics"); }, [tid, activePid]);
  useEffect(() => { if (nav) openProj(nav.projectId); }, [nav]);
  const isTp = tab === "topics";
  const createTopic = () => {
    if (!conn || (isTp ? !available : !selProj)) return;
    setQOpen(false);
    if (isTp) {
      onSQ("");
      editTopic();
    } else {
      setPQuery("");
      void p.onCreateTopic(selProj!.id);
    }
  };
  const qLbl = isTp ? t("搜索话题", "Search topics") : t("搜索项目和会话", "Search projects and conversations");
  const newLbl = t("新建话题", "New topic");
  const setLbl = t("设置", "Settings");
  const curQ = isTp ? sQ : pQuery;
  const selectPage = p.onSelectSettingsPage ?? ((id: SettingsPage) => onMod(SETTINGS_PAGES[id][1]));
  const settingsNav = (
    <div className={navClass}>
      <Button variant="ghost" className="mb-3 justify-start gap-2 px-3 py-2 text-sm font-medium" onPress={p.onExitSettings}>{icon("arrow-left", 18)}{setLbl}</Button>
      <SettingsNavigation page={p.settingsPage ?? modulePage(p.settingsModule)} onSelect={selectPage} />
    </div>
  );
  const searchCtl = isTp && p.onSearchConversations ? (
    <Button size="sm" isIconOnly variant="ghost" className="kulo-navigation-search-trigger shrink-0" aria-label={t("搜索对话正文", "Search conversation messages")}
      onPress={p.onSearchConversations}>{icon("search")}</Button>
  ) : (
    <Popover isOpen={qOpen} onOpenChange={setQOpen}>
      <Button size="sm" isIconOnly variant={curQ.trim() ? "secondary" : "ghost"} className="kulo-navigation-search-trigger shrink-0" aria-label={qLbl}>{icon("search")}</Button>
      <Popover.Content placement="bottom end" className="w-72 max-w-[calc(100vw-2rem)]"><Popover.Dialog aria-label={qLbl}>
        <SearchField key={tab} variant="secondary" className="kulo-navigation-search" aria-label={qLbl} value={curQ} onChange={isTp ? onSQ : setPQuery} fullWidth>
          <SearchField.Group>
            <SearchField.SearchIcon /><SearchField.Input ref={qRef} autoFocus placeholder={`${qLbl}…`} />
            <SearchField.ClearButton aria-label={t(`清空${isTp ? "话题" : "项目"}搜索`, `Clear ${isTp ? "topic" : "project"} search`)} />
          </SearchField.Group>
        </SearchField>
      </Popover.Dialog></Popover.Content>
    </Popover>
  );
  const scopeLabel = isTp ? t("话题", "Topics") : t("项目", "Projects");
  const mainNav = (
    <>
      <Separator />
      <div className={navClass}>
        <header className="flex shrink-0 items-center gap-1">
          <Dropdown>
            <Button size="sm" variant="ghost" className="mr-auto gap-1" aria-label={t("切换话题或项目", "Switch topics or projects")}>
              <span className="text-xs text-muted">{scopeLabel}</span>{icon("chevron-down", 12, true)}
            </Button>
            <Dropdown.Popover placement="bottom start">
              <Dropdown.Menu aria-label={t("导航", "Navigation")} onAction={(key) => {
                setQOpen(false);
                setTab(key === "projects" ? "projects" : "topics");
              }}>
                {navMenuItem("topics", t("话题", "Topics"), icon("forum"))}
                {navMenuItem("projects", t("项目", "Projects"), icon("folder"))}
              </Dropdown.Menu>
            </Dropdown.Popover>
          </Dropdown>
          {searchCtl}
          <Button size="sm" isIconOnly variant="ghost" aria-label={!isTp && selProj ? t(`在 ${selProj.name} 新建话题`, `New topic in ${selProj.name}`) : newLbl}
            isDisabled={!conn || (isTp ? !available : !selProj)} onPress={createTopic} className="kulo-navigation-create shrink-0">{icon("add")}</Button>
        </header>
        {isTp ? (
          <nav className="kulo-navigation-list kulo-topic-tree scrollbar flex min-h-0 flex-1 flex-col overflow-y-auto" aria-label={t("话题列表", "Topics")}>
            {tree.map(({ topic, expanded, expandable }) => (
              <TopicTreeRow key={topic.id} topic={topic} selected={topic.id === selectedId} connected={conn} activity={act[topic.id]}
                attentionCount={notices.get(topic.id)?.attentionCount ?? 0} failureCount={notices.get(topic.id)?.failureCount}
                expanded={expanded} expandable={expandable} onToggle={onToggle} onTopicsChange={p.onTopicsChange}
                onSelect={onSel} onPatch={onPatch} onRequestDelete={onReqDel} />
            ))}
            {!tree.length && <p className="px-2 py-6 text-center text-sm text-muted">{q ? t("没有匹配的话题", "No matching topics") : t("暂无话题", "No topics yet")}</p>}
          </nav>
        ) : (
          <ProjectsSidebar {...p} topicActivity={act} onSelectTopic={onSel} creating={creating} onCreatingChange={setCreating} selectedProjectId={selPid}
            onSelectedProjectChange={setSelPid} query={pQuery} onQueryChange={setPQuery} onRequestDeleteTopic={onReqDel}
            onManageDevices={() => {
              onMod("machines");
              onSet();
            }} />
        )}
      </div>
      <footer className="kulo-navigation-footer flex shrink-0 items-center justify-between gap-2 pt-2">
        <Button size="sm" variant="ghost" className="kulo-navigation-footer-action min-w-0 justify-start gap-2 px-3" onPress={onSet}>{icon("settings")}{setLbl}</Button>
        <UsageStatsPopover settings={p.settings} envs={p.envs} messagesCount={p.messagesCount} />
      </footer>
    </>
  );
  const onCallClosed = inSet ? () => void raf(() => focusEl(sbRef.current?.querySelector('nav button[aria-current="page"]'))) : undefined;
  const onDelCancel = () => {
    r.refoc = undefined;
    setDelTgt(undefined);
  };
  const onDelClose = () => {
    const id = r.refoc;
    r.refoc = undefined;
    if (id !== undefined) focusRow(id);
  };
  return (
    <div ref={sbRef} className={`kulo-sidebar flex h-full min-h-0 flex-col gap-2 ${videoCall ? "kulo-sidebar--video scrollbar overflow-y-auto" : ""}`}>
      {(!inSet || hasSidebarVoiceCall(voice?.call.call)) && (
        <div className="shrink-0">
          <AgentTerminal agentName={main?.name ?? p.agentName} connected={conn} entries={p.terminalEntries} live={p.agentLive} activityScope={tid} tickets={tickets}
            settings={p.settings} onSettingsUpdated={p.onSettingsUpdated}
            mainChatSelected={!inSet && !ptid && !p.activePersonalBotId && !!curTopic?.master} onAgentClick={p.onAgentClick} onOpenCallTopic={p.onSelectTopic} onCallClosed={onCallClosed} />
        </div>
      )}
      {!inSet && (people.length > 0 || (!!p.personalBots?.length && p.onSelectPersonalBot)) && (
        <div className="scrollbar flex max-h-[35%] min-h-0 flex-col gap-0.5 overflow-y-auto">
          {people.length > 0 && <AgentNavigation agents={people} activeId={selectedId} activity={act} />}
          {!!p.personalBots?.length && p.onSelectPersonalBot && <PersonalBotSidebarList
            bots={p.personalBots} selectedBotId={ptid ? null : (p.activePersonalBotId ?? null)}
            connected={conn} onSelectBot={p.onSelectPersonalBot} onUpdateBot={p.onUpdatePersonalBot} />}
        </div>
      )}
      {!inSet && conn && error && <ErrAlert msg={error} retry={reload} />}
      {inSet ? settingsNav : mainNav}
      <DeleteConfirmDialog open={!!delTgt} title={t("删除会话？", "Delete conversation?")} stop={stop}
        body={delTgt ? t(`删除「${delTgt.tp.title || "新对话"}」。`, `Delete “${delTgt.tp.title || "New conversation"}”. `) : ""}
        confirmLabel={t("删除会话", "Delete conversation")} busy={del.busy} error={del.error}
        onCancel={onDelCancel} onConfirm={() => { if (delTgt) void del.run(delTgt.tp, stop); }} onCloseComplete={onDelClose} />
    </div>
  );
}
