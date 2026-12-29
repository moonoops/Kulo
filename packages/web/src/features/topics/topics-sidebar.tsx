import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, Separator, Tooltip } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { KuloApiError } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { useAsyncAction } from "../../lib/async-hooks";
import { useCollaboration } from "../collaboration/context";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { unfinishedTicket, type SidebarSharedProps } from "../projects/project-model";
import { useDesktopUpdater } from "../settings/desktop-updater";
import type { SettingsModuleId } from "../settings/settings-helpers";
import { SettingsNavigation } from "../settings/settings-navigation";
import { modulePage, pageIcon, pageTitle, SETTINGS_PAGES, type SettingsPage } from "../settings/settings-pages";
import { hasSidebarVoiceCall } from "../voice/voice-call-panel";
import { useVoiceWorkspace } from "../voice/voice-context";
import { PersonalBotSidebarList } from "../personal-bots/personal-bot-sidebar-list";
import { AgentTerminal } from "./agent-terminal";
import type { AgentTerminalEntry } from "./agent-terminal-state";
import { AgentNavigation, TopicTreeRow } from "./topic-navigation";
import { isChatParticipant, topicTree } from "./topic-tree";
import { DeleteConfirmDialog, ErrAlert, icon, type TopicPatch } from "./topic-row";
import { ExternalAgentQuotaPopover } from "./external-agent-quota-popover";
import { focusEl, indexTopicNotifications, raf } from "./use-topic-activity";

export interface TopicsSidebarProps extends Omit<SidebarSharedProps, "onProjectsChange"> {
  agentName: string; terminalEntries: readonly AgentTerminalEntry[]; agentLive?: P.LiveStreamState;
  assistantNotice?: "attention" | "unread";
  onAgentClick: () => void; settingsMode: boolean; settingsModule: SettingsModuleId; settingsPage?: SettingsPage; onSelectSettingsPage?: (id: SettingsPage) => void;
  onSelectSettingsModule: (id: SettingsModuleId) => void; onEnterSettings: () => void; onExitSettings: () => void;
  settings: P.KuloSettingsView | null; onSettingsUpdated: (settings: P.KuloSettingsView) => void;
  onDeleteTopic: (topicId: string, stopTasks?: boolean) => Promise<void>;
  onSearchConversations: () => void; deliveryScope?: string;
  personalBots?: readonly P.PersonalBridgeAccountView[];
  activePersonalBotId?: string | null;
  onSelectPersonalBot?: (accountId: string) => void;
  onUpdatePersonalBot?: (accountId: string, patch: { displayName?: string; avatarUrl?: string }) => Promise<unknown>;
}

export function TopicsSidebar(p: TopicsSidebarProps) {
  const { t } = useI18n();
  const voice = useVoiceWorkspace();
  const { agents, editTopic, available, error, reload } = useCollaboration();
  const people = agents.filter((agent) => agent.id !== "kulo" && isChatParticipant(agent));
  const main = agents.find((agent) => agent.id === "kulo");
  const videoCall = voice?.call.call?.video;
  const navClass = `flex flex-1 flex-col gap-2 ${voice?.call.call?.live ? "min-h-32 pointer-coarse:min-h-40" : videoCall ? "min-h-40" : "min-h-0"}`;
  const {
    topics, projects, tickets, topicActivity: act = {}, connected: conn, settingsMode: inSet, activeTopicId: tid, projectedTicketId: ptid,
    onSelectSettingsModule: onMod, onEnterSettings: onSet,
  } = p;
  const sbRef = useRef<HTMLDivElement>(null);
  const updater = useDesktopUpdater();
  const [confirmUpdateOpen, setConfirmUpdateOpen] = useState(false);
  const curTopic = topics.find((tp) => tp.id === tid);
  const [delTgt, setDelTgt] = useState<{ tp: P.TopicSummary; stop: boolean }>();
  const hasActiveWork = tickets.some(unfinishedTicket) || Boolean(voice?.call.call);
  const onRequestUpdateRestart = () => {
    if (hasActiveWork) setConfirmUpdateOpen(true);
    else void updater.applyAndRestart();
  };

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
  const tree = useMemo(() => inSet ? [] : topicTree(topics, collapsed, projects), [inSet, topics, collapsed, projects]);
  const selectedId = ptid || p.activePersonalBotId ? "" : tid;
  const notices = useMemo(() => inSet ? undefined : indexTopicNotifications(tickets), [inSet, tickets]);
  const nextId = (id: string) => {
    const i = tree.findIndex(({ topic }) => topic.id === id);
    return i >= 0 ? (tree[i + 1]?.topic.id ?? tree[i - 1]?.topic.id ?? null) : undefined;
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
  const r = useRef({ refoc: undefined as string | null | undefined, sel: p.onSelectTopic, patch: patchTp, clr: del.clearError }).current;
  Object.assign(r, { sel: p.onSelectTopic, patch: patchTp, clr: del.clearError });
  const onSel = useCallback((id: string) => r.sel(id), []);
  const onPatch = useCallback((patch: TopicPatch, tp: P.TopicSummary) => r.patch(tp, patch), []);
  const onReqDel = useCallback((tp: P.TopicSummary) => {
    r.clr();
    setDelTgt({ tp, stop: false });
  }, []);
  const createTopic = () => {
    if (conn && available) editTopic();
  };
  const setLbl = t("设置", "Settings");
  const plansLabel = pageTitle("schedules");
  const selectPage = p.onSelectSettingsPage ?? ((id: SettingsPage) => onMod(SETTINGS_PAGES[id][1]));
  const navigation = inSet ? (
    <div className={navClass}>
      <Button variant="ghost" className="mb-3 justify-start gap-2 px-3 py-2 text-sm font-medium" onPress={p.onExitSettings}>{icon("arrow-left", 18)}{setLbl}</Button>
      <SettingsNavigation page={p.settingsPage ?? modulePage(p.settingsModule)} onSelect={selectPage} />
    </div>
  ) : (
    <>
      <Separator />
      <div className={navClass}>
        <header className="flex shrink-0 items-center gap-1">
          <h2 className="kulo-group-title mr-auto px-2">{t("话题", "Topics")}</h2>
          <Button size="sm" isIconOnly variant="ghost" className="kulo-navigation-search-trigger shrink-0" aria-label={t("搜索对话正文", "Search conversation messages")}
            onPress={p.onSearchConversations}>{icon("search")}</Button>
          <Button size="sm" isIconOnly variant="ghost" aria-label={t("新建话题", "New topic")} isDisabled={!conn || !available}
            onPress={createTopic} className="kulo-navigation-create shrink-0">{icon("add")}</Button>
        </header>
        <nav className="kulo-navigation-list kulo-topic-tree scrollbar flex min-h-0 flex-1 flex-col overflow-y-auto" aria-label={t("话题列表", "Topics")}>
          {tree.map(({ topic, expanded, expandable }) => (
            <TopicTreeRow key={topic.id} topic={topic} selected={topic.id === selectedId} connected={conn} activity={act[topic.id]}
              attentionCount={notices?.get(topic.id)?.attentionCount ?? 0} failureCount={notices?.get(topic.id)?.failureCount}
              expanded={expanded} expandable={expandable} onToggle={onToggle} onTopicsChange={p.onTopicsChange}
              onSelect={onSel} onPatch={onPatch} onRequestDelete={onReqDel} />
          ))}
          {!tree.length && <p className="px-2 py-6 text-center text-sm text-muted">{t("暂无话题", "No topics yet")}</p>}
        </nav>
      </div>
      {updater.supported && updater.status?.state === "ready" && updater.status.availableVersion && (
        <div className="shrink-0 pt-1">
          <Button
            size="sm"
            variant="secondary"
            className="w-full justify-between px-3"
            isPending={updater.busy}
            isDisabled={updater.busy}
            onPress={onRequestUpdateRestart}
          >
            <span className="truncate">{t(`新版本 v${updater.status.availableVersion} 已就绪`, `v${updater.status.availableVersion} ready`)}</span>
            <span className="shrink-0 font-medium">{t("重启更新", "Restart")}</span>
          </Button>
        </div>
      )}
      <footer className="kulo-navigation-footer flex shrink-0 items-center justify-between gap-2 pt-2">
        <Tooltip delay={350} closeDelay={0}>
          <Button isIconOnly variant="ghost" aria-label={setLbl} onPress={onSet}>{icon("settings", 18)}</Button>
          <Tooltip.Content placement="top">{setLbl}</Tooltip.Content>
        </Tooltip>
        <div className="flex shrink-0 items-center gap-1">
          <Tooltip delay={350} closeDelay={0}>
            <Button isIconOnly variant="ghost" aria-label={plansLabel} aria-haspopup="dialog" onPress={() => selectPage("schedules")}>
              {icon(pageIcon("schedules"), 18)}
            </Button>
            <Tooltip.Content placement="top">{plansLabel}</Tooltip.Content>
          </Tooltip>
          <ExternalAgentQuotaPopover key={p.deliveryScope} settings={p.settings} envs={p.envs} />
        </div>
      </footer>
    </>
  );
  const onCallClosed = inSet ? () => void raf(() => focusEl(sbRef.current?.querySelector('nav button[aria-current="page"]'))) : undefined;
  const onDelCancel = () => {
    r.refoc = delTgt?.tp.id;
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
            settings={p.settings} onSettingsUpdated={p.onSettingsUpdated} assistantNotice={p.assistantNotice}
            mainChatSelected={!inSet && !ptid && !p.activePersonalBotId && !!curTopic?.master} onAgentClick={p.onAgentClick} onOpenCallTopic={p.onSelectTopic} onCallClosed={onCallClosed} />
        </div>
      )}
      {!inSet && (people.length > 0 || (!!p.personalBots?.length && p.onSelectPersonalBot)) && (
        <div className="scrollbar flex max-h-[35%] min-h-0 flex-col gap-0.5 overflow-y-auto">
          {people.length > 0 && <AgentNavigation agents={people} activeId={selectedId} activity={act} notices={notices} />}
          {!!p.personalBots?.length && p.onSelectPersonalBot && <PersonalBotSidebarList
            bots={p.personalBots} selectedBotId={ptid ? null : (p.activePersonalBotId ?? null)}
            connected={conn} onSelectBot={p.onSelectPersonalBot} onUpdateBot={p.onUpdatePersonalBot} />}
        </div>
      )}
      {!inSet && conn && error && <ErrAlert msg={error} retry={reload} />}
      {navigation}
      <DeleteConfirmDialog open={!!delTgt} title={t("删除会话？", "Delete conversation?")} stop={stop}
        body={delTgt ? t(`删除「${delTgt.tp.title || "新对话"}」。`, `Delete “${delTgt.tp.title || "New conversation"}”. `) : ""}
        confirmLabel={t("删除会话", "Delete conversation")} busy={del.busy} error={del.error}
        onCancel={onDelCancel} onConfirm={() => { if (delTgt) void del.run(delTgt.tp, stop); }} onCloseComplete={onDelClose} />
      <ConfirmDialog
        open={confirmUpdateOpen}
        title={t("立即重启并更新？", "Restart and update now?")}
        description={t("当前有进行中的任务或通话，重启更新将在几秒后重新启动应用。", "An active task or call is running. Restarting will relaunch Kulo in a few seconds.")}
        confirmLabel={t("立即重启更新", "Restart & update")}
        cancelLabel={t("稍后", "Later")}
        status="warning"
        onCancel={() => setConfirmUpdateOpen(false)}
        onConfirm={() => {
          setConfirmUpdateOpen(false);
          void updater.applyAndRestart();
        }}
      />
    </div>
  );
}
