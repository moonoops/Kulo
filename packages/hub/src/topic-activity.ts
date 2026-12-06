import type * as P from "@kulo/protocol";

export function topicActivity(messages: readonly P.ChatDisplayItem[], live: P.LiveStreamState): P.TopicActivity {
  const ids = messages.filter((m) => m.role === "assistant").map((m) => m.id);
  const { busy, queuedCount } = live;
  return ids.length ? { busy, queuedCount, lastAssistantMessageId: Math.max(...ids) } : { busy, queuedCount };
}
