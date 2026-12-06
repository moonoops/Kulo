import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { defineEntry, type Conversation, type ConversationId, type Cursor, type Harness, type JsonObject } from "@earendil-works/pi-durable";
import { redactSecrets, type VoiceCallEvent, type VoiceCallTranscriptTurn } from "@kulo/protocol";
import { compact } from "./core/validation.js";
import { KuloStateDoc, summarizeTopicPreview, type KuloDurableState } from "./state.js";
import type { VoiceCallSummaryInput } from "./voice-calls.js";
import { VoiceTranscriptEntry, type VoiceTranscriptData } from "./voice-transcripts.js";

export interface VoiceCallSummaryData {
  callId: string; durationMs: number; turnCount: number;
  delegatedTicketIds: string[]; startedAt: number; endedAt: number;
}
export interface ResolvedVoiceConversation {
  conversation: Conversation; conversationId: number; topicId: string; archived: boolean;
}

export const VoiceCallSummaryEntry = defineEntry<VoiceCallSummaryData & JsonObject>("kulo.voice.summary");

const clampInt = (v: number) => (!Number.isFinite(v) || v <= 0 ? 0 : Math.floor(v));
const sanitizeId = (v: string, redact: (t: string) => string, max: number) =>
  redact(redactSecrets(v)).replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, max);

export function buildVoiceCallSummaryData(
  input: { callId: string; durationMs: number; turnCount: number; delegatedTicketIds?: readonly string[]; startedAt: number; endedAt: number },
  redact: (text: string) => string,
): VoiceCallSummaryData {
  const seen = new Set<string>(), delegatedTicketIds: string[] = [];
  for (const rawId of input.delegatedTicketIds ?? []) {
    if (typeof rawId !== "string") continue;
    const id = sanitizeId(rawId, redact, 160);
    if (id && !seen.has(id)) { seen.add(id); delegatedTicketIds.push(id); if (delegatedTicketIds.length >= 64) break; }
  }
  const startedAt = clampInt(input.startedAt);
  return {
    callId: sanitizeId(input.callId, redact, 240) || "voice_call",
    durationMs: clampInt(input.durationMs), turnCount: clampInt(input.turnCount),
    delegatedTicketIds, startedAt, endedAt: Math.max(startedAt, clampInt(input.endedAt)),
  };
}

export function formatVoiceCallDurationZh(durationMs: number): string {
  const s = Math.max(0, Math.round(clampInt(durationMs) / 1000));
  if (s < 60) return `${s}秒`;
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), rem = s % 60;
  if (h > 0) return m > 0 ? `${h}小时${m}分` : `${h}小时`;
  return rem > 0 ? `${m}分${rem}秒` : `${m}分`;
}

export function formatVoiceCallSummaryText(summary: Pick<VoiceCallSummaryData, "durationMs" | "turnCount" | "delegatedTicketIds">): string {
  const parts = ["语音通话", formatVoiceCallDurationZh(summary.durationMs), `${clampInt(summary.turnCount)} 句交流`];
  if (summary.delegatedTicketIds.length) parts.push(`${summary.delegatedTicketIds.length} 项任务`);
  return parts.join(" · ");
}

export function collectCallDelegatedTicketIds(
  state: Readonly<KuloDurableState> | undefined, conversationId: number, startedAt: number,
  observedTicketIds: readonly string[], hadDelegations: boolean,
): string[] {
  const ids: string[] = [], seen = new Set<string>();
  const add = (id: string) => { if (id && !seen.has(id)) { seen.add(id); ids.push(id); } };
  for (const id of observedTicketIds) add(id);
  if (hadDelegations && state?.tickets) {
    for (const t of Object.values(state.tickets)
      .filter((t) => t.originConversationId === conversationId && t.createdAt >= startedAt)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))) add(t.id);
  }
  return ids;
}

export async function resolveBoundVoiceConversation(
  harness: Harness, conversationId: number, allowArchived: boolean, context: Context = BACKGROUND_CONTEXT,
): Promise<ResolvedVoiceConversation | undefined> {
  const state = await harness.snapshot(KuloStateDoc, context);
  const mappedId = state?.conversationToTopic?.[String(conversationId)];
  const topic = (mappedId ? state?.topics?.[mappedId] : undefined)
    ?? Object.values(state?.topics ?? {}).find((item) => item.conversationId === conversationId);
  if (!topic || topic.deletedAt || (!allowArchived && topic.archived)) return undefined;
  const conversation = await harness.conversation(conversationId as ConversationId, context);
  return conversation ? { conversation, conversationId, topicId: topic.id, archived: Boolean(topic.archived) } : undefined;
}

export async function persistVoiceTranscript(
  deps: {
    target: ResolvedVoiceConversation; event: Extract<VoiceCallEvent, { type: "transcript" }>; callId: string;
    processUserText: (text: string) => Promise<string>; redact: (text: string) => string;
    refreshConversation: (conversationId: number) => void;
    recordTopicActivity: (topicId: string, preview: { preview: string; at?: number }, conversationId: number) => void;
  },
  context: Context = BACKGROUND_CONTEXT,
): Promise<boolean> {
  const { target, event, callId } = deps;
  const processed = event.role === "user" ? await deps.processUserText(event.text) : deps.redact(event.text);
  const text = deps.redact(redactSecrets(processed)).trim();
  if (!text) return false;
  const createdAt = Date.now();
  const data: VoiceTranscriptData = compact({
    callId: deps.redact(redactSecrets(callId)), role: event.role, text, createdAt,
    itemId: event.id || undefined, incomplete: event.incomplete ? true : undefined,
  });
  await target.conversation.submit({
    type: "write",
    entry: {
      kind: VoiceTranscriptEntry.kind, data: data as VoiceTranscriptData & JsonObject,
      model: [{ role: "user", content: `[KULO_VOICE_CONTEXT: ${event.role === "user" ? "用户" : "Kulo"}在通话中说]\n${text}`, timestamp: createdAt }],
    },
    ...(event.id ? { requestId: `voice-transcript:${callId}:${event.role}:${event.id}` } : {}),
  }, context);
  deps.refreshConversation(target.conversationId);
  const preview = summarizeTopicPreview([{ role: event.role, text, createdAt }]);
  if (preview && !target.archived) deps.recordTopicActivity(target.topicId, preview, target.conversationId);
  return true;
}

export async function writeVoiceCallSummaryEntry(
  conversation: Conversation, data: VoiceCallSummaryData, context: Context = BACKGROUND_CONTEXT,
): Promise<void> {
  await conversation.submit({
    type: "write", entry: { kind: VoiceCallSummaryEntry.kind, data: data as VoiceCallSummaryData & JsonObject },
    requestId: `voice-summary:${data.callId}`,
  }, context);
}

export async function persistVoiceCallSummary(
  deps: {
    harness: Harness; target: ResolvedVoiceConversation; input: VoiceCallSummaryInput;
    redact: (text: string) => string; refreshConversation: (conversationId: number) => void;
  },
  context: Context = BACKGROUND_CONTEXT,
): Promise<void> {
  const state = await deps.harness.snapshot(KuloStateDoc, context);
  const delegatedTicketIds = collectCallDelegatedTicketIds(
    state, deps.target.conversationId, deps.input.startedAt, deps.input.delegatedTicketIds, deps.input.hadDelegations,
  );
  await writeVoiceCallSummaryEntry(deps.target.conversation, buildVoiceCallSummaryData({ ...deps.input, delegatedTicketIds }, deps.redact), context);
  deps.refreshConversation(deps.target.conversationId);
}

export async function readVoiceCallTranscriptTurns(
  conversation: Conversation, callId: string, redact: (text: string) => string, context: Context = BACKGROUND_CONTEXT,
): Promise<VoiceCallTranscriptTurn[]> {
  const cleanCallId = callId.trim();
  if (!cleanCallId) return [];
  const turns: VoiceCallTranscriptTurn[] = [];
  let cursor: Cursor | undefined, scanned = 0;
  do {
    const page = await conversation.entries({ order: "ascending" }, 200, cursor, context);
    for (const entry of page.items) {
      if (!VoiceTranscriptEntry.is(entry) || entry.data.callId !== cleanCallId) continue;
      const text = redact(redactSecrets(String(entry.data.text ?? ""))).trim();
      if (!text) continue;
      turns.push(compact({
        id: typeof entry.data.itemId === "string" && entry.data.itemId ? entry.data.itemId : undefined,
        role: entry.data.role === "assistant" ? ("assistant" as const) : ("user" as const),
        text,
        createdAt: typeof entry.data.createdAt === "number" && Number.isFinite(entry.data.createdAt) ? entry.data.createdAt : undefined,
        incomplete: entry.data.incomplete === true ? (true as const) : undefined,
      }));
    }
    scanned += page.items.length;
    cursor = page.next;
  } while (cursor && scanned < 4_000);
  return turns;
}
