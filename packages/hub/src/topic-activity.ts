import type * as P from "@kulo/protocol";

export function topicActivity(messages: readonly P.ChatDisplayItem[], live: P.LiveStreamState): P.TopicActivity {
  let latest: P.ChatDisplayItem | undefined;
  for (const m of messages) {
    if (m.role === "assistant" && (!latest || m.id > latest.id)) latest = m;
  }
  const { busy, queuedCount } = live;
  if (!latest) return { busy, queuedCount };
  return { busy, queuedCount, lastAssistantMessageId: latest.id, ...(latest.createdAt ? { lastAssistantMessageAt: latest.createdAt } : {}) };
}
