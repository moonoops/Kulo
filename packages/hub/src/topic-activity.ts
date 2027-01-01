import * as P from "@kulo/protocol";

export function topicActivity(messages: readonly P.ChatDisplayItem[], live: P.LiveStreamState): P.TopicActivity {
  const latest = P.latestAssistantReply(messages);
  const { busy, queuedCount } = live;
  if (!latest) return { busy, queuedCount };
  const assistantMessageAts = P.recentAssistantMessageAts(messages);
  return {
    busy,
    queuedCount,
    lastAssistantMessageId: latest.id,
    ...(latest.createdAt ? { lastAssistantMessageAt: latest.createdAt } : {}),
    ...(assistantMessageAts.length ? { assistantMessageAts } : {}),
  };
}
