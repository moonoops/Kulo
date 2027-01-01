import { memo } from "react";
import { Button, Checkbox } from "@heroui/react";
import type { EnvNodeDescriptor, KuloSettingsView, PersonalBridgeAccountView, WorkspaceAgent } from "@kulo/protocol";
import { collaborationApi } from "../../collaboration-api";
import { useI18n } from "../../kulo-i18n";
import { useAsyncAction } from "../../lib/async-hooks";
import { useCollaboration } from "../collaboration/context";
import { personalBotDisplayName } from "../personal-bots/personal-bot-catalog";
import { PersonalBotSidebarRow } from "../personal-bots/personal-bot-sidebar-list";
import type { SidebarSharedProps } from "../projects/project-model";
import { WorkspaceAvatar } from "../settings/workspace-avatar";
import { applySidebarOrder, useSidebarOrder } from "./sidebar-order";
import { SidebarReorderList } from "./sidebar-reorder-list";
import { TopicAvatar } from "./topic-avatar";
import { ErrAlert, icon, TopicRow, type TopicRowProps } from "./topic-row";
import { isWorkspaceAgentDisconnected, resolveSidebarNotice, SidebarStatusBadge } from "./sidebar-status";
import { mergeSavedTopic } from "./topic-tree";
import { resolveAvatarRing, WorkAvatar } from "./work-avatar";
import "./topic-navigation.css";

const sidebarAvatarSize = 32;

export function AgentNavigation({ agents, activeId, activity, notices, scope, bots, selectedBotId, connected, settings, envs, onSelectBot, onUpdateBot }: {
  notices?: ReadonlyMap<string, { attentionCount: number; failureCount: number }>;
  agents: WorkspaceAgent[]; activeId: string; activity: SidebarSharedProps["topicActivity"];
  scope?: string; bots?: readonly PersonalBridgeAccountView[]; selectedBotId?: string | null; connected: boolean;
  settings?: KuloSettingsView | null; envs?: readonly EnvNodeDescriptor[];
  onSelectBot?: (accountId: string) => void;
  onUpdateBot?: (accountId: string, patch: { displayName?: string; avatarUrl?: string }) => Promise<unknown>;
}) {
  const { t } = useI18n();
  const { editAgent, openTopic } = useCollaboration();
  const order = useSidebarOrder("agents", scope);
  const rows = agents.map((agent) => {
    const selected = activeId === agent.topicId;
    const state = activity?.[agent.topicId];
    const disconnected = isWorkspaceAgentDisconnected(agent, settings, envs);
    const unread = !!state?.unread;
    const unreadCount = state?.unreadCount ?? (unread ? 1 : 0);
    const working = connected && !disconnected && !!state?.working;
    const notice = notices?.get(agent.topicId);
    const failed = !!notice?.failureCount;
    const waiting = !!notice?.attentionCount;
    const ring = resolveAvatarRing({ working, attention: waiting, failed, disconnected });
    const badge = resolveSidebarNotice({ failed, attention: waiting, disconnected, unread, unreadCount });
    const label = failed ? t(`${agent.name}，有任务失败`, `${agent.name}, failed task`)
      : waiting ? t(`${agent.name}，有待处理事项`, `${agent.name}, needs attention`)
      : disconnected ? t(`${agent.name}，已断线`, `${agent.name}, disconnected`)
      : unread ? t(`${agent.name}，有新进度`, `${agent.name}, new progress`) : agent.name;
    return { id: `agent:${agent.id}`, label: agent.name, content: (
      <div className="kulo-navigation-row kulo-personal-bot-nav-row" data-editable="true" data-selected={selected || undefined}
        data-disconnected={disconnected || undefined} data-has-status={badge ? "true" : undefined} data-unread={badge?.kind === "unread" ? "true" : undefined}>
        <Button variant="ghost" className="kulo-personal-bot-select" onPress={() => openTopic(agent.topicId)}
          aria-current={selected ? "page" : undefined}
          aria-label={working ? t(`${label}，正在工作`, `${label}, working`) : label}>
          <WorkAvatar ring={ring} disconnected={disconnected}>
            <WorkspaceAvatar agentId={agent.id} avatar={agent.avatar} size={sidebarAvatarSize} name={agent.name} />
          </WorkAvatar>
          <span className="kulo-sidebar-row-name min-w-0 flex-1 truncate text-left" title={agent.name}>{agent.name}</span>
        </Button>
        {badge && <span className="kulo-sidebar-status-slot" data-notice={badge.kind} aria-hidden="true"><SidebarStatusBadge notice={badge} /></span>}
        <div className="kulo-personal-bot-nav-actions">
          <Button size="sm" isIconOnly variant="ghost" onPress={() => editAgent(agent.id)}
            aria-label={t(`${agent.name} 设置`, `${agent.name} settings`)}>{icon("settings", 16)}</Button>
        </div>
      </div>
    ) };
  });
  if (onSelectBot) for (const bot of bots ?? []) {
    rows.push({ id: `bot:${bot.accountId}`, label: personalBotDisplayName(bot), content: (
      <PersonalBotSidebarRow bot={bot} connected={connected} selected={selectedBotId === bot.accountId}
        onSelect={() => onSelectBot(bot.accountId)} onUpdateBot={onUpdateBot} />
    ) });
  }
  if (!rows.length) return null;
  return <SidebarReorderList label={t("Agent 列表", "Agents")} rows={applySidebarOrder(rows, order.ids)} onReorder={order.save}
    className="kulo-personal-bot-sidebar scrollbar min-h-0 flex-auto overflow-y-auto" />;
}

type TreeRowProps = TopicRowProps & {
  connected: boolean; expanded: boolean; expandable: boolean;
  onToggle: (id: string) => void;
  onTopicsChange: SidebarSharedProps["onTopicsChange"];
};

export const TopicTreeRow = memo(function TopicTreeRow({
  connected, expandable, expanded, onToggle, onTopicsChange, ...row
}: TreeRowProps) {
  const { agents, editTopic } = useCollaboration();
  const { t } = useI18n();
  const { topic } = row;
  const c = topic.collaboration;
  const item = c?.kind === "item";
  const changeDone = useAsyncAction(async (done: boolean) => {
    if (!item || !connected) return;
    const saved = await collaborationApi.saveTopic({ id: topic.id, revision: c.revision, done });
    onTopicsChange((topics) => mergeSavedTopic(topics, saved));
  }, { fallbackError: t("无法更新事项", "Could not update this item") });
  const history = item && topic.projectId && c.done === undefined;
  const control = history ? (
    <Button variant="ghost" isIconOnly size="sm" className="kulo-topic-disclosure" aria-label={t(`标记完成 ${topic.title}`, `Mark ${topic.title} complete`)}
      isDisabled={!connected || changeDone.busy} onPress={() => void changeDone.run(true)}>{icon("history", 14, true)}</Button>
  ) : item ? (
    <Checkbox variant="primary" isSelected={!!c.done} onChange={(done) => void changeDone.run(done)}
      isDisabled={!connected || changeDone.busy} aria-label={t(`完成事项 ${topic.title}`, `Complete ${topic.title}`)}>
      <Checkbox.Content><Checkbox.Control><Checkbox.Indicator /></Checkbox.Control></Checkbox.Content>
    </Checkbox>
  ) : expandable ? (
    <Button variant="ghost" isIconOnly size="sm" className="kulo-topic-disclosure" aria-expanded={expanded}
      onPress={() => onToggle(topic.id)} aria-label={expanded
        ? t(`收起 ${topic.title}`, `Collapse ${topic.title}`) : t(`展开 ${topic.title}`, `Expand ${topic.title}`)}>
      {icon(expanded ? "chevron-down" : "chevron-right", 14)}
    </Button>
  ) : <span className="kulo-topic-disclosure" aria-hidden="true" />;
  const activity = !connected && row.activity?.working ? { ...row.activity, working: false, running: false } : row.activity;
  const ring = resolveAvatarRing({
    working: activity?.working,
    attention: row.attentionCount > 0,
    failed: (row.failureCount ?? 0) > 0,
  });
  const portrait = !item && <WorkAvatar ring={ring}>
    <TopicAvatar title={topic.title} avatar={c?.avatar} members={c?.members ?? ["kulo"]} agents={agents} size={36} />
  </WorkAvatar>;
  return <>
    <TopicRow {...row} activity={activity} control={control} portrait={portrait} onEdit={() => editTopic(topic.id)}
      onAddItem={item || topic.draft ? undefined : () => editTopic(undefined, topic.id)} />
    {changeDone.error && <ErrAlert msg={changeDone.error} />}
  </>;
});

