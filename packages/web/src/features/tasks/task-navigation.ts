export interface TaskChatReturn { topicId: string; top: number; requested: boolean }

export const composerDraftKey = (topicId: string, ticketId?: string) => (ticketId ? `ticket:${ticketId}` : `topic:${topicId}`);
export const restoreComposerDraft = (drafts: Record<string, string>, key: string, text: string) => ({
  ...drafts, [key]: drafts[key] ? `${text}\n${drafts[key]}`.trim() : text,
});
export const resolveTaskChatReturn = (captured: TaskChatReturn | null, topicId: string, projectionOpen: boolean, settingsOpen: boolean) =>
  !captured || settingsOpen || captured.topicId !== topicId ? { captured: null, restore: null }
  : projectionOpen ? { captured, restore: null }
  : { captured: null, restore: captured.requested ? captured : null };

export function restoredChatScroll(top: number, scrollHeight: number, clientHeight: number) {
  const scrollTop = Math.max(0, Math.min(top, scrollHeight - clientHeight));
  const dist = Math.max(0, scrollHeight - clientHeight - scrollTop);
  return { scrollTop, nearBottom: dist < 120, showToBottom: dist > 180 };
}
