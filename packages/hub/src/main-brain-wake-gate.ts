import { ROOT_CONVERSATION_ID, type EntryDraft, type JsonObject } from "@earendil-works/pi-durable";
import { CoordinatorEventEntry } from "./state.js";

export interface WakeGateStateSlice {
  topics?: Record<string, { conversationId?: number; deletedAt?: number }>;
  conversationToTopic?: Record<string, string>;
  conversationToTicket?: Record<string, string>;
  conversationToSubagent?: Record<string, string>;
}

/**
 * Pure leaf gate (B6): returns true when an async wake targeting `conversationId`
 * belongs to an ACP main-brain orchestrator conversation and MUST be recorded as a
 * passive `type: "write"` context entry instead of `type: "input"` (which would
 * silently trigger a paid-API `pi-durable` GenerationTask).
 */
export function shouldSubmitAsContextOnlyWrite(
  isAcpMainBrainActive: boolean,
  conversationId: number,
  state?: WakeGateStateSlice,
): boolean {
  if (!isAcpMainBrainActive) return false;
  if (!Number.isSafeInteger(conversationId) || conversationId <= 0) return false;
  const key = String(conversationId);
  if (state?.conversationToTicket?.[key] || state?.conversationToSubagent?.[key]) return false;
  if (state?.conversationToTopic?.[key]) return true;
  if (state?.topics) {
    for (const topic of Object.values(state.topics)) {
      if (topic && topic.deletedAt === undefined && topic.conversationId === conversationId) {
        return true;
      }
    }
    return false;
  }
  return conversationId === Number(ROOT_CONVERSATION_ID);
}

/**
 * Builds a passive context-only entry draft for `conversation.submit({ type: "write", entry })`.
 * Hidden from chat UI bubbles (`CoordinatorEventEntry`), persisted in `pi-durable`, and
 * replayed into the ACP main brain on the user's next turn via unsynced delta replay.
 */
export function buildContextOnlyWriteEntry(
  content: string,
  kind: string = CoordinatorEventEntry.kind,
  data: Record<string, unknown> = {},
): EntryDraft {
  const now = Date.now();
  return {
    kind,
    data: { ...data, contextOnly: true, at: now } as JsonObject,
    model: [{ role: "user", content, timestamp: now }],
  };
}
