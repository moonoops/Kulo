import * as P from "@kulo/protocol";

/** Both snapshots and live updates may arrive after a newer acknowledgement. */
export function mergeReadCursors(current: Record<string, number> | undefined, incoming: Record<string, number>) {
  const advanced = Object.entries(incoming).filter(([id, at]) => id && Number.isSafeInteger(at) && at > 0
    && (!current || !Object.hasOwn(current, id) || at > current[id]!));
  return advanced.length ? { ...current, ...Object.fromEntries(advanced) } : current ?? {};
}

export function topicMessageTime(topic: P.TopicSummary, activity?: P.TopicActivity, loadedAt = 0) {
  return Math.max(loadedAt, topic.lastAssistantMessageAt ?? topic.lastMessageAt ?? 0, activity?.lastAssistantMessageAt ?? 0) || topic.updatedAt;
}

/** The activity stream, topic list and selected conversation arrive independently. */
export function visibleTopicRead(topic: P.TopicSummary | undefined, activity: P.TopicActivity | undefined, messages: readonly P.ChatDisplayItem[]) {
  if (!topic || topic.deletedAt != null || topic.draft || topic.archived) return;
  let reply: P.ChatDisplayItem | undefined, loadedAt = 0;
  for (const m of messages) {
    if (m.delivery || (m.role !== "user" && !P.isUserFacingAssistantMessage(m))) continue;
    loadedAt = Math.max(loadedAt, m.createdAt ?? 0);
    if (m.role === "assistant" && (!reply || m.id > reply.id)) reply = m;
  }
  if (!reply || (activity?.lastAssistantMessageId ?? 0) > reply.id) return;
  if (topic.lastAssistantMessageAt === undefined && loadedAt && loadedAt < (topic.lastMessageAt ?? 0)) return;
  const readAt = reply.createdAt ?? activity?.lastAssistantMessageAt ?? topicMessageTime(topic, activity);
  if (readAt < Math.max(topic.lastAssistantMessageAt ?? 0, activity?.lastAssistantMessageAt ?? 0)) return;
  if (Number.isSafeInteger(readAt) && readAt > 0) return { topicId: topic.id, readAt };
}
