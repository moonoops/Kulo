import type { MainSessionNotificationEvent, TopicSummary } from "@kulo/protocol";
import type { HubState } from "../../kulo-api";

type BadgeSource = Pick<HubState, "subscriptionsReady" | "topicReadAt" | "topicActivities"> & {
  deliveryScope?: string; topics: readonly TopicSummary[];
};

// A delayed notification can arrive after the read of the original reply.
export function replyPosition(event: MainSessionNotificationEvent, source: Pick<BadgeSource, "topicReadAt" | "topicActivities">) {
  if (!source.topicReadAt || event.kind !== "reply_completed") return;
  if (event.messageAt !== undefined) return event.messageAt;
  // Older Hubs publish topic activity before the notification, without messageAt.
  const at = source.topicActivities[event.topicId]?.lastAssistantMessageAt;
  return at && at <= event.createdAt ? at : event.createdAt;
}

/** Keep only Hub positions, never notification text. Alerts and legacy Hubs
 * retain their local, dismiss-on-focus behavior. */
export function createNotificationBadges(publish: (count: number) => void) {
  const replies = new Map<string, { conversationId: number; times: Set<number> }>();
  let scope: string | undefined, ready = false, local = 0, applied = -1;
  const update = () => {
    let count = local;
    for (const group of replies.values()) count += group.times.size;
    if (count !== applied) {
      applied = count;
      publish(count);
    }
  };
  const selectScope = (next: string | undefined) => {
    if (scope === next) return;
    scope = next;
    ready = false;
    replies.clear();
    local = 0;
  };
  const add = (topic: TopicSummary, at: number) => {
    const group = replies.get(topic.id);
    if (group?.conversationId === topic.conversationId) group.times.add(at);
    else replies.set(topic.id, { conversationId: topic.conversationId, times: new Set([at]) });
  };
  return {
    receive(deliveryScope: string | undefined, topic: TopicSummary, at: number | undefined) {
      selectScope(deliveryScope);
      if (at !== undefined) add(topic, at);
      else local++;
      update();
    },
    activate() {
      local = 0;
      update();
    },
    sync({ deliveryScope, subscriptionsReady, topics, topicReadAt, topicActivities }: BadgeSource, enabled: boolean) {
      selectScope(deliveryScope);
      if (!enabled) {
        replies.clear();
        local = 0;
      } else if (subscriptionsReady && !topicReadAt) {
        replies.clear();
      } else if (subscriptionsReady && topicReadAt) {
        const active = new Set<string>();
        for (const topic of topics) {
          if (topic.deletedAt != null || topic.archived || topic.draft) continue;
          const id = topic.id, readAt = topicReadAt[id] ?? 0;
          active.add(id);
          const group = replies.get(id);
          if (group) {
            for (const at of group.times) if (at <= readAt) group.times.delete(at);
            if (!group.times.size || group.conversationId !== topic.conversationId) replies.delete(id);
          }
          // On reconnect only the last assistant reply is known. Never invent
          // unread history from a topic edit, a user message or a missing cursor.
          if (ready || !readAt) continue;
          const activity = topicActivities[id], at = activity?.lastAssistantMessageAt;
          if (at && at > readAt && !activity.busy) add(topic, at);
        }
        for (const id of replies.keys()) if (!active.has(id)) replies.delete(id);
      }
      ready = enabled && subscriptionsReady && !!topicReadAt;
      update();
    },
  };
}
