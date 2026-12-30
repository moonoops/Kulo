import { isActiveRootConversation, type KuloDurableState } from "./state.js";

/** A personal ledger entry has no implicit grant for a topic, project or other Agent. */
export function canReadPersonalDigests(
  state: Readonly<KuloDurableState> | undefined,
  target: { topicId: string; conversationId: number; projectId?: string | null },
): boolean {
  const home = state?.topics?.root;
  return target.topicId === "root" && !target.projectId && !home?.projectId
    && !home?.archived && !home?.archivedFromRoot && isActiveRootConversation(target.conversationId, state);
}
