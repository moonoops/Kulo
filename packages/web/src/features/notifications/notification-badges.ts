import type { MainSessionNotificationEvent, TopicSummary } from "@kulo/protocol";
import type { HubState } from "../../kulo-api";

type BadgeSource = Pick<HubState, "connected" | "subscriptionsReady" | "topicReadAt" | "topicActivities"> & {
  deliveryScope?: string; topics: readonly TopicSummary[];
};
export type NotificationReadState = {
  localReadAt?: Readonly<Record<string, number>>;
  deferredTopicId?: string;
};

export const validPosition = (at: unknown): at is number => typeof at === "number" && Number.isSafeInteger(at) && at > 0;
export const readThrough = (source: Pick<BadgeSource, "topicReadAt">, id: string, view?: NotificationReadState) =>
  Math.max(source.topicReadAt?.[id] ?? 0, view?.localReadAt?.[id] ?? 0);

const latestReplyAt = (summary?: number, activity?: number, before = Infinity) =>
  Math.max(validPosition(summary) && summary <= before ? summary : 0, validPosition(activity) && activity <= before ? activity : 0);

// A delayed notification can arrive after the read of the original reply.
export function replyPosition(
  event: Pick<MainSessionNotificationEvent, "kind" | "topicId" | "messageAt" | "createdAt">,
  source: Pick<BadgeSource, "topicReadAt" | "topicActivities" | "topics">,
) {
  if (!source.topicReadAt || event.kind !== "reply_completed") return;
  if (event.messageAt !== undefined) return event.messageAt;
  // A legacy notification can precede the activity frame. The time it was
  // delivered is an upper bound, never a position the chat must read up to.
  const summary = source.topics.find(topic => topic.id === event.topicId)?.lastAssistantMessageAt;
  return latestReplyAt(summary, source.topicActivities[event.topicId]?.lastAssistantMessageAt, event.createdAt) || undefined;
}

type TopicBadges = {
  conversationId: number;
  replies: Set<number>;
  latest: number;
  legacyBaseline: number;
  local: number;
};

/** Keep only Hub positions, never notification text. Alerts and legacy Hubs
 * retain their local, dismiss-on-focus behavior. */
export function createNotificationBadges(publish: (count: number) => void) {
  const groups = new Map<string, TopicBadges>();
  let scope: string | undefined, deferredTopicId: string | undefined, applied = -1, suspended = false;
  const update = () => {
    let count = 0;
    for (const [id, { replies, latest, local }] of groups) {
      count += local;
      // A visible conversation may still be waiting for its message frame.
      // Hide the count temporarily without advancing a cursor or losing alerts.
      if (id === deferredTopicId) continue;
      count += replies.size;
      // A snapshot can prove one more unread reply. It cannot tell us how
      // many intervening messages or streaming updates there were.
      if (latest && !replies.has(latest)) count++;
    }
    if (count !== applied) {
      applied = count;
      publish(count);
    }
  };
  const selectScope = (next: string | undefined) => {
    if (scope === next) return;
    scope = next;
    deferredTopicId = undefined;
    groups.clear();
    applied = -1;
  };
  const groupFor = (topic: TopicSummary, legacyBaseline = 0) => {
    const group = groups.get(topic.id);
    if (group?.conversationId === topic.conversationId) return group;
    const next = { conversationId: topic.conversationId, replies: new Set<number>(), latest: 0, legacyBaseline, local: 0 };
    groups.set(topic.id, next);
    return next;
  };
  return {
    receive(deliveryScope: string | undefined, topic: TopicSummary, at: number | undefined) {
      selectScope(deliveryScope);
      const group = groupFor(topic);
      if (at !== undefined) group.replies.add(at);
      else group.local++;
      update();
    },
    activate() {
      for (const group of groups.values()) group.local = 0;
      if (!suspended) update();
    },
    clearDisplay() {
      // Keep unread positions across policy changes. A fresh check must
      // authorize any positive value before it can be displayed again.
      applied = 0;
      publish(0);
    },
    sync(source: BadgeSource, enabled: boolean, view?: NotificationReadState) {
      const { deliveryScope, connected, subscriptionsReady, topics, topicReadAt, topicActivities } = source;
      selectScope(deliveryScope);
      deferredTopicId = view?.deferredTopicId;
      suspended = !connected || !subscriptionsReady || !deliveryScope;
      if (!enabled) {
        groups.clear();
      } else if (suspended) {
        // The shell invalidates its badge when the connection drops. Reapply
        // the next authorized count even if it equals the pre-disconnect one.
        applied = -1;
        return;
      } else {
        const active = new Set<string>();
        for (const topic of topics) {
          if (topic.deletedAt != null || topic.archived || topic.draft || !Number.isSafeInteger(topic.conversationId)) continue;
          const id = topic.id, readAt = readThrough(source, id, view);
          active.add(id);
          const activity = topicActivities[id]?.lastAssistantMessageAt;
          const summary = topic.lastAssistantMessageAt;
          const latest = latestReplyAt(summary, activity);
          // Legacy snapshots with no cursor and no explicit summary only
          // establish a baseline. Later replies still count from the first one.
          const legacy = summary === undefined && !readAt;
          const group = groupFor(topic, legacy ? latest : 0);
          if (!topicReadAt) group.replies.clear();
          else for (const at of group.replies) if (at <= readAt) group.replies.delete(at);
          group.latest = topicReadAt && latest > readAt && (!legacy || latest > group.legacyBaseline) ? latest : 0;
        }
        for (const id of groups.keys()) if (!active.has(id)) groups.delete(id);
      }
      update();
    },
  };
}
