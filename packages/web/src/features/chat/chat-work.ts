import type { ChatWork, TopicSummary, WorkspaceAgent } from "@kulo/protocol";
import { useMemo } from "react";
import type { HubConnection } from "../shell/use-workbench-state";
import type { TopicActivityState } from "../topics/use-topic-activity";

export type WorkingMember = {
  id: string; name: string; startedAt: number;
  ticketId: string; work: ChatWork;
};

type Activity = Record<string, TopicActivityState>;
type Source = Pick<HubConnection, "connected" | "subscriptionsReady" | "ticketsLoaded" | "conversationLoaded" | "activeTopicId" | "tickets">;
type Agent = Pick<WorkspaceAgent, "id" | "name" | "enabled">;
const group = (topic?: TopicSummary) => topic?.collaboration?.kind === "topic" || topic?.collaboration?.kind === "item";

// Never infer a person's activity from a busy model, unread result, or ticket role.
// The Hub supplies a public chat and an exact run only for user-facing execution.
export function chatWorkState(
  hub: Source, topics: readonly TopicSummary[], current: string | undefined, agents: readonly Agent[], states: Activity,
) {
  const ready = hub.connected && hub.subscriptionsReady && hub.ticketsLoaded;
  const byId = new Map(topics.filter(t => !t.archived && !t.deletedAt && !t.draft && t.collaboration?.enabled !== false).map(t => [t.id, t]));
  const connected = ready && hub.conversationLoaded && current === hub.activeTopicId && !!current && group(byId.get(current));
  if (!ready) return { activity: states, connected, members: [] };
  const names = new Map(agents.filter(a => a.enabled !== false).map(a => [a.id, a.name]));
  const members = new Map<string, WorkingMember>();
  const working = new Set<string>();
  for (const ticket of hub.tickets) {
    const work = ticket.chatWork;
    if (!work || ticket.status !== "running" || ticket.resultReview || ticket.waiting || ticket.cleanupPending) continue;
    const topic = byId.get(work.topicId);
    if (!topic || topic.conversationId !== work.conversationId) continue;
    const c = topic.collaboration;
    if (c && !c.members.includes(work.memberId)) continue;
    working.add(topic.id);
    if (c?.kind === "item" && c.parentId && byId.get(c.parentId)?.collaboration?.kind === "topic") working.add(c.parentId);
    if (!connected || current !== topic.id) continue;
    const name = names.get(work.memberId);
    if (!name) continue;
    // One control targets one run. When a member has overlapping jobs, show
    // the oldest until it ends, then give the next one a fresh collapsed pill.
    const active = members.get(work.memberId);
    if (active && (active.startedAt < work.startedAt ||
        (active.startedAt === work.startedAt && active.ticketId <= ticket.id))) continue;
    members.set(work.memberId, {
      id: work.memberId, name, startedAt: work.startedAt, ticketId: ticket.id, work,
    });
  }
  const activity = working.size ? { ...states } : states;
  for (const id of working) {
    const row = states[id] ?? { running: false, queued: false, unread: false, unreadCount: 0 };
    activity[id] = { ...row, working: true };
  }
  return { activity, connected, members: [...members.values()].sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id)) };
}

export async function stopChatWork(send: HubConnection["sendWsWithAck"], member: WorkingMember) {
  const { ticketId, work } = member;
  await send({ type: "ticket.stop", ticketId, chatWork: work, reason: "用户主动停止本次任务" });
}

export function useChatWork(hub: HubConnection, topics: readonly TopicSummary[], current: string | undefined, agents: readonly Agent[], states: Activity) {
  const { connected, subscriptionsReady, ticketsLoaded, conversationLoaded, activeTopicId, tickets, sendWsWithAck } = hub;
  const { activity, ...props } = useMemo(() => chatWorkState(
    { connected, subscriptionsReady, ticketsLoaded, conversationLoaded, activeTopicId, tickets }, topics, current, agents, states,
  ), [connected, subscriptionsReady, ticketsLoaded, conversationLoaded, activeTopicId, tickets, topics, current, agents, states]);
  return { activity, pills: { ...props, onStop: (member: WorkingMember) => stopChatWork(sendWsWithAck, member) } };
}
