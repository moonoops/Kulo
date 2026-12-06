import { ROOT_CONVERSATION_ID, type EntryDraft, type JsonObject } from "@earendil-works/pi-durable";
import { CoordinatorEventEntry } from "./state.js";

export interface WakeGateStateSlice {
  topics?: Record<string, { conversationId?: number; deletedAt?: number }>;
  conversationToTopic?: Record<string, string>;
  conversationToTicket?: Record<string, string>;
  conversationToSubagent?: Record<string, string>;
}

export function shouldSubmitAsContextOnlyWrite(
  isAcpMainBrainActive: boolean, conversationId: number, state?: WakeGateStateSlice,
): boolean {
  if (!isAcpMainBrainActive || !Number.isSafeInteger(conversationId) || conversationId <= 0) return false;
  const key = String(conversationId);
  if (state?.conversationToTicket?.[key] || state?.conversationToSubagent?.[key]) return false;
  if (state?.conversationToTopic?.[key]) return true;
  if (state?.topics) return Object.values(state.topics).some((t) => Boolean(t && t.deletedAt === undefined && t.conversationId === conversationId));
  return conversationId === Number(ROOT_CONVERSATION_ID);
}

export function buildContextOnlyWriteEntry(
  content: string, kind: string = CoordinatorEventEntry.kind, data: Record<string, unknown> = {},
): EntryDraft {
  const now = Date.now();
  return { kind, data: { ...data, contextOnly: true, at: now } as JsonObject, model: [{ role: "user", content, timestamp: now }] };
}
