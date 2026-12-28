import { isMainBrainProviderId, type TopicAssistant } from "@kulo/protocol";
import { ROOT_CONVERSATION_ID, type EntryDraft, type JsonObject } from "@earendil-works/pi-durable";
import { CoordinatorEventEntry } from "./state.js";

export interface WakeGateStateSlice {
  topics?: Record<string, { conversationId?: number; deletedAt?: number; assistant?: TopicAssistant }>;
  workspaceLanes?: Record<string, { assistant: TopicAssistant }>;
  conversationToTopic?: Record<string, string>;
  conversationToTicket?: Record<string, string>;
  conversationToSubagent?: Record<string, string>;
}

export function shouldSubmitAsContextOnlyWrite(
  isAcpMainBrainActive: boolean, conversationId: number, state?: WakeGateStateSlice, assistant?: TopicAssistant,
): boolean {
  if (!Number.isSafeInteger(conversationId) || conversationId <= 0) return false;
  const key = String(conversationId);
  if (state?.conversationToTicket?.[key] || state?.conversationToSubagent?.[key]) return false;
  const tid = state?.conversationToTopic?.[key];
  const topic = tid ? state?.topics?.[tid] : Object.values(state?.topics ?? {}).find(t => t?.conversationId === conversationId);
  const chosen = assistant ?? state?.workspaceLanes?.[key]?.assistant ?? topic?.assistant;
  if (chosen ? !isMainBrainProviderId(chosen.mainBrain?.provider) : !isAcpMainBrainActive) return false;
  if (topic) return topic.deletedAt == null;
  return !!tid || (!state?.topics && conversationId === Number(ROOT_CONVERSATION_ID));
}

export function buildContextOnlyWriteEntry(
  content: string, kind: string = CoordinatorEventEntry.kind, data: Record<string, unknown> = {},
): EntryDraft {
  const now = Date.now();
  return { kind, data: { ...data, contextOnly: true, at: now } as JsonObject, ...(data.detachedReview ? {} : { model: [{ role: "user" as const, content, timestamp: now }] }) };
}
