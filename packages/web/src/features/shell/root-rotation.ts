import type { TopicSummary } from "@kulo/protocol";

export interface TopicFrameCheckResult { accept: boolean; rotatedTo?: number }

export function evaluateTopicConversationFrame(p: {
  frameTopicId?: string; frameVersion?: number; frameConversationId?: number; activeTopicId: string;
  activeConversationId?: number; selectionVersion: number; versionedSelections: boolean; changingTopic: boolean;
}): TopicFrameCheckResult {
  const topicOk = !p.frameTopicId || p.frameTopicId === p.activeTopicId;
  const verOk = p.frameVersion === undefined ? !p.versionedSelections || !p.changingTopic : p.frameVersion === p.selectionVersion;
  if (!topicOk || !verOk) return { accept: false };
  if (p.frameConversationId !== undefined && p.activeConversationId !== undefined && p.frameConversationId !== p.activeConversationId) {
    return (p.frameTopicId ?? p.activeTopicId) === "root" && p.frameConversationId > p.activeConversationId
      ? { accept: true, rotatedTo: p.frameConversationId }
      : { accept: false };
  }
  return { accept: true };
}

export const findRootConversationId = (topics: readonly TopicSummary[]): number | undefined =>
  topics.find((topic) => topic.id === "root")?.conversationId;
