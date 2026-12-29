import * as P from "@kulo/protocol";

/** Both snapshots and live updates may arrive after a newer acknowledgement. */
export function mergeReadCursors(current: Record<string, number> | undefined, incoming: Record<string, number>) {
  const advanced = Object.entries(incoming).filter(([id, at]) => id && Number.isSafeInteger(at) && at > 0
    && (!current || !Object.hasOwn(current, id) || at > current[id]!));
  return advanced.length ? { ...current, ...Object.fromEntries(advanced) } : current ?? {};
}

export function topicMessageTime(topic: P.TopicSummary, activity?: P.TopicActivity, loadedAt = 0) {
  return Math.max(loadedAt, topic.lastMessageAt ?? 0, activity?.lastAssistantMessageAt ?? 0) || topic.updatedAt;
}

/** The activity stream, topic list and selected conversation arrive independently. */
export function visibleTopicRead(topic: P.TopicSummary | undefined, activity: P.TopicActivity | undefined, messages: readonly P.ChatDisplayItem[]) {
  if (!topic || topic.deletedAt || topic.draft) return;
  let loadedAt = 0, assistantId = 0, loaded = false;
  for (const m of messages) {
    if (m.delivery || (m.role === "assistant" && !P.isUserFacingAssistantMessage(m))) continue;
    loaded = true;
    loadedAt = Math.max(loadedAt, m.createdAt ?? 0);
    if (m.role === "assistant") assistantId = Math.max(assistantId, m.id);
  }
  if (!loaded || (activity?.lastAssistantMessageId ?? 0) > assistantId) return;
  const readAt = topicMessageTime(topic, activity, loadedAt);
  if (loadedAt && loadedAt < readAt) return;
  if (Number.isSafeInteger(readAt) && readAt > 0) return { topicId: topic.id, readAt };
}
