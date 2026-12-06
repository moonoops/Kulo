import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { defineEntry, type Conversation, type ConversationId, type Cursor, type Harness, type JsonObject } from "@earendil-works/pi-durable";
import { redactSecrets, type VoiceCallEvent, type VoiceCallTranscriptTurn } from "@kulo/protocol";
import { compact } from "./core/validation.js";
import { KuloStateDoc, summarizeTopicPreview, type KuloDurableState } from "./state.js";
import type { VoiceCallSummaryInput } from "./voice-calls.js";
import { VoiceTranscriptEntry, type VoiceTranscriptData } from "./voice-transcripts.js";

export interface VoiceCallSummaryData {
  callId: string; durationMs: number; turnCount: number; delegatedTicketIds: string[]; startedAt: number; endedAt: number;
}
export interface ResolvedVoiceConversation { conversation: Conversation; conversationId: number; topicId: string; archived: boolean }
export const VoiceCallSummaryEntry = defineEntry<VoiceCallSummaryData & JsonObject>("kulo.voice.summary");

const clampInt = (v: number) => (!Number.isFinite(v) || v <= 0 ? 0 : Math.floor(v));
const cleanId = (v: string, redact: (t: string) => string, max: number) => redact(redactSecrets(v)).replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, max);

export function buildVoiceCallSummaryData(
  input: { callId: string; durationMs: number; turnCount: number; delegatedTicketIds?: readonly string[]; startedAt: number; endedAt: number },
  redact: (text: string) => string,
): VoiceCallSummaryData {
  const seen = new Set<string>(), delegatedTicketIds: string[] = [];
  for (const raw of input.delegatedTicketIds ?? []) {
    if (typeof raw !== "string") continue;
    const id = cleanId(raw, redact, 160);
    if (id && !seen.has(id)) { seen.add(id); delegatedTicketIds.push(id); if (delegatedTicketIds.length >= 64) break; }
  }
  const startedAt = clampInt(input.startedAt);
  return {
    callId: cleanId(input.callId, redact, 240) || "voice_call", durationMs: clampInt(input.durationMs),
    turnCount: clampInt(input.turnCount), delegatedTicketIds, startedAt, endedAt: Math.max(startedAt, clampInt(input.endedAt)),
  };
}

export function formatVoiceCallDurationZh(ms: number): string {
  const s = Math.max(0, Math.round(clampInt(ms) / 1000));
  if (s < 60) return `${s}秒`;
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), rem = s % 60;
  return h > 0 ? (m > 0 ? `${h}小时${m}分` : `${h}小时`) : (rem > 0 ? `${m}分${rem}秒` : `${m}分`);
}

export function formatVoiceCallSummaryText(s: Pick<VoiceCallSummaryData, "durationMs" | "turnCount" | "delegatedTicketIds">): string {
  const parts = ["语音通话", formatVoiceCallDurationZh(s.durationMs), `${clampInt(s.turnCount)} 句交流`];
  if (s.delegatedTicketIds.length) parts.push(`${s.delegatedTicketIds.length} 项任务`);
  return parts.join(" · ");
}

export function collectCallDelegatedTicketIds(
  state: Readonly<KuloDurableState> | undefined, convId: number, startedAt: number, observed: readonly string[], hadDel: boolean,
): string[] {
  const seen = new Set<string>(), ids: string[] = [];
  const add = (id: string) => { if (id && !seen.has(id)) { seen.add(id); ids.push(id); } };
  for (const id of observed) add(id);
  if (hadDel && state?.tickets) {
    for (const t of Object.values(state.tickets).filter((t) => t.originConversationId === convId && t.createdAt >= startedAt)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))) add(t.id);
  }
  return ids;
}

export async function resolveBoundVoiceConversation(
  harness: Harness, convId: number, allowArchived: boolean, ctx: Context = BACKGROUND_CONTEXT,
): Promise<ResolvedVoiceConversation | undefined> {
  const st = await harness.snapshot(KuloStateDoc, ctx), mapped = st?.conversationToTopic?.[String(convId)];
  const topic = (mapped ? st?.topics?.[mapped] : undefined) ?? Object.values(st?.topics ?? {}).find((t) => t.conversationId === convId);
  if (!topic || topic.deletedAt || (!allowArchived && topic.archived)) return undefined;
  const conversation = await harness.conversation(convId as ConversationId, ctx);
  return conversation ? { conversation, conversationId: convId, topicId: topic.id, archived: Boolean(topic.archived) } : undefined;
}

export async function persistVoiceTranscript(
  deps: {
    target: ResolvedVoiceConversation; event: Extract<VoiceCallEvent, { type: "transcript" }>; callId: string;
    processUserText: (text: string) => Promise<string>; redact: (text: string) => string;
    refreshConversation: (conversationId: number) => void;
    recordTopicActivity: (topicId: string, preview: { preview: string; at?: number }, conversationId: number) => void;
  },
  ctx: Context = BACKGROUND_CONTEXT,
): Promise<boolean> {
  const { target, event: ev, callId } = deps;
  const text = deps.redact(redactSecrets(ev.role === "user" ? await deps.processUserText(ev.text) : deps.redact(ev.text))).trim();
  if (!text) return false;
  const createdAt = Date.now();
  const data: VoiceTranscriptData = compact({ callId: deps.redact(redactSecrets(callId)), role: ev.role, text, createdAt, itemId: ev.id || undefined, incomplete: ev.incomplete ? true : undefined });
  await target.conversation.submit({
    type: "write",
    entry: { kind: VoiceTranscriptEntry.kind, data: data as VoiceTranscriptData & JsonObject, model: [{ role: "user", content: `[KULO_VOICE_CONTEXT: ${ev.role === "user" ? "用户" : "Kulo"}在通话中说]\n${text}`, timestamp: createdAt }] },
    ...(ev.id ? { requestId: `voice-transcript:${callId}:${ev.role}:${ev.id}` } : {}),
  }, ctx);
  deps.refreshConversation(target.conversationId);
  const preview = summarizeTopicPreview([{ role: ev.role, text, createdAt }]);
  if (preview && !target.archived) deps.recordTopicActivity(target.topicId, preview, target.conversationId);
  return true;
}

export const writeVoiceCallSummaryEntry = (conv: Conversation, data: VoiceCallSummaryData, ctx: Context = BACKGROUND_CONTEXT) =>
  conv.submit({ type: "write", entry: { kind: VoiceCallSummaryEntry.kind, data: data as VoiceCallSummaryData & JsonObject }, requestId: `voice-summary:${data.callId}` }, ctx).then(() => undefined);

export async function persistVoiceCallSummary(
  deps: { harness: Harness; target: ResolvedVoiceConversation; input: VoiceCallSummaryInput; redact: (text: string) => string; refreshConversation: (conversationId: number) => void },
  ctx: Context = BACKGROUND_CONTEXT,
): Promise<void> {
  const delegatedTicketIds = collectCallDelegatedTicketIds(await deps.harness.snapshot(KuloStateDoc, ctx), deps.target.conversationId, deps.input.startedAt, deps.input.delegatedTicketIds, deps.input.hadDelegations);
  await writeVoiceCallSummaryEntry(deps.target.conversation, buildVoiceCallSummaryData({ ...deps.input, delegatedTicketIds }, deps.redact), ctx);
  deps.refreshConversation(deps.target.conversationId);
}

export async function readVoiceCallTranscriptTurns(
  conv: Conversation, callId: string, redact: (text: string) => string, ctx: Context = BACKGROUND_CONTEXT,
): Promise<VoiceCallTranscriptTurn[]> {
  const clean = callId.trim(); if (!clean) return [];
  const turns: VoiceCallTranscriptTurn[] = [];
  let cursor: Cursor | undefined, scanned = 0;
  do {
    const page = await conv.entries({ order: "ascending" }, 200, cursor, ctx);
    for (const e of page.items) {
      if (!VoiceTranscriptEntry.is(e) || e.data.callId !== clean) continue;
      const text = redact(redactSecrets(String(e.data.text ?? ""))).trim();
      if (text) turns.push(compact({
        id: typeof e.data.itemId === "string" && e.data.itemId ? e.data.itemId : undefined,
        role: e.data.role === "assistant" ? ("assistant" as const) : ("user" as const), text,
        createdAt: typeof e.data.createdAt === "number" && Number.isFinite(e.data.createdAt) ? e.data.createdAt : undefined,
        incomplete: e.data.incomplete === true ? (true as const) : undefined,
      }));
    }
    scanned += page.items.length; cursor = page.next;
  } while (cursor && scanned < 4_000);
  return turns;
}
