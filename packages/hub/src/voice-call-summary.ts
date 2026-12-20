import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { defineEntry, type Conversation, type ConversationId, type Cursor, type Harness, type JsonObject } from "@earendil-works/pi-durable";
import { redactSecrets, type TicketRecord, type VoiceCallEvent, type VoiceCallTranscriptTurn } from "@kulo/protocol";
import { compact } from "./core/validation.js";
import { isWorkerRelayCommitted, isWorkerRelayOriginCurrent, workerRelayKey } from "./scheduler-relay.js";
import { KuloStateDoc, summarizeTopicPreview } from "./state.js";
import type { VoiceCallSummaryInput } from "./voice-calls.js";
import { buildVoiceBrief, type VoiceBrief, type VoiceBriefInput } from "./voice-brief.js";
import { VoiceTranscriptEntry, type VoiceTranscriptData } from "./voice-transcripts.js";
export { persistVoiceFact } from "./voice-facts.js";

export async function canAnnounceTicketUpdate(harness: Pick<Harness, "commit">, expected: Readonly<TicketRecord>) {
  const { finalRelay, runEpoch } = expected;
  const receipt = finalRelay?.runEpoch === runEpoch ? finalRelay : undefined;
  // Terminal results must have won the asynchronous delivery claim. Inline replies already have a speaker.
  if (receipt ? receipt.state !== "submitted" : expected.latestReport?.state !== "progress" || expected.finalRelayPending) return false;
  return harness.commit(async (tx) => {
    const t = (await tx.doc(KuloStateDoc)).tickets[expected.id];
    if (!t || t.status !== expected.status || t.runEpoch !== runEpoch || workerRelayKey(t) !== workerRelayKey(expected)) return false;
    if (receipt) return t.finalRelay?.state === "submitted" && isWorkerRelayCommitted(tx, t.id, receipt.key);
    return t.status === "running" && isWorkerRelayOriginCurrent(tx, expected);
  }, BACKGROUND_CONTEXT);
}

export interface VoiceCallSummaryData extends VoiceBrief {
  callId: string; durationMs: number; turnCount: number; delegatedTicketIds: string[]; startedAt: number; endedAt: number;
}
export interface ResolvedVoiceConversation { conversation: Conversation; conversationId: number; topicId: string; archived: boolean }
export const VoiceCallSummaryEntry = defineEntry<VoiceCallSummaryData & JsonObject>("kulo.voice.summary");

const clampInt = (v: number) => (!Number.isFinite(v) || v <= 0 ? 0 : Math.floor(v));
const cleanId = (v: string, redact: (t: string) => string, max: number) =>
  redact(redactSecrets(v)).replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, max);

export function buildVoiceCallSummaryData(
  input: { callId: string; durationMs: number; turnCount: number; delegatedTicketIds?: readonly string[]; startedAt: number; endedAt: number } & VoiceBriefInput,
  redact: (text: string) => string,
): VoiceCallSummaryData {
  const delegatedTicketIds = [...new Set(
    (input.delegatedTicketIds ?? []).map((r) => (typeof r === "string" ? cleanId(r, redact, 160) : "")).filter(Boolean),
  )].slice(0, 64);
  const startedAt = clampInt(input.startedAt);
  return {
    callId: cleanId(input.callId, redact, 240) || "voice_call", durationMs: clampInt(input.durationMs),
    turnCount: clampInt(input.turnCount), delegatedTicketIds, startedAt, endedAt: Math.max(startedAt, clampInt(input.endedAt)),
    ...buildVoiceBrief(input, redact),
  };
}
export function formatVoiceCallSummaryText(s: Pick<VoiceCallSummaryData, "durationMs" | "turnCount" | "delegatedTicketIds"> & VoiceBrief): string {
  const sec = Math.max(0, Math.round(clampInt(s.durationMs) / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const dur = sec < 60 ? `${sec}秒` : h > 0 ? (m > 0 ? `${h}小时${m}分` : `${h}小时`) : (sec % 60 > 0 ? `${m}分${sec % 60}秒` : `${m}分`);
  const title = [s.video ? "视频通话" : "语音通话", s.resumed && "已续接", dur, `${clampInt(s.turnCount)} 句交流`,
    s.delegatedTicketIds.length > 0 && `${s.delegatedTicketIds.length} 项任务`,
    s.usage && `Live 预估 $${s.usage.estimatedUsd.toFixed(4)}`].filter(Boolean).join(" · ");
  return s.brief ? `${title}\n${s.brief}` : title;
}
export async function resolveBoundVoiceConversation(
  harness: Harness, convId: number, allowArchived: boolean, ctx: Context = BACKGROUND_CONTEXT,
): Promise<ResolvedVoiceConversation | undefined> {
  const st = await harness.snapshot(KuloStateDoc, ctx);
  const mapped = st?.conversationToTopic?.[String(convId)];
  const topic = (mapped ? st?.topics?.[mapped] : undefined) ?? Object.values(st?.topics ?? {}).find((t) => t.conversationId === convId);
  if (!topic || topic.deletedAt || (!allowArchived && topic.archived)) return undefined;
  const conversation = await harness.conversation(convId as ConversationId, ctx);
  return conversation ? { conversation, conversationId: convId, topicId: topic.id, archived: Boolean(topic.archived) } : undefined;
}
export async function persistVoiceTranscript(
  deps: {
    target: ResolvedVoiceConversation; event: Extract<VoiceCallEvent, { type: "transcript" }>; callId: string; projectScope?: string | null;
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
  const data: VoiceTranscriptData = compact({
    callId: deps.redact(redactSecrets(callId)), role: ev.role, text, createdAt, itemId: ev.id || undefined, incomplete: ev.incomplete ? true : undefined,
  });
  await target.conversation.submit({
    type: "write",
    entry: {
      kind: VoiceTranscriptEntry.kind,
      data: compact({ ...data, projectScope: deps.projectScope }) as VoiceTranscriptData & JsonObject,
      model: [{ role: "user", content: `[KULO_VOICE_CONTEXT: ${ev.role === "user" ? "用户" : "Kulo"}在通话中说]\n${text}`, timestamp: createdAt }],
    },
    ...(ev.id ? { requestId: `voice-transcript:${callId}:${ev.role}:${ev.id}` } : {}),
  }, ctx);
  deps.refreshConversation(target.conversationId);
  const preview = summarizeTopicPreview([{ role: ev.role, text, createdAt }]);
  if (preview && !target.archived) deps.recordTopicActivity(target.topicId, preview, target.conversationId);
  return true;
}
export async function persistVoiceCallSummary(
  deps: { harness: Harness; target: ResolvedVoiceConversation; input: VoiceCallSummaryInput; redact: (text: string) => string; refreshConversation: (conversationId: number) => void },
  ctx: Context = BACKGROUND_CONTEXT,
): Promise<void> {
  const st = await deps.harness.snapshot(KuloStateDoc, ctx);
  const fromState = deps.input.hadDelegations && st?.tickets
    ? Object.values(st.tickets).filter((t) => t.originConversationId === deps.target.conversationId
      && t.createdAt >= deps.input.startedAt && t.createdAt <= deps.input.endedAt)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)).map((t) => t.id)
    : [];
  const data = buildVoiceCallSummaryData({ ...deps.input, delegatedTicketIds: [...deps.input.delegatedTicketIds, ...fromState] }, deps.redact);
  await deps.target.conversation.submit({
    type: "write", entry: { kind: VoiceCallSummaryEntry.kind,
      data: compact({ ...data, projectScope: deps.input.projectScope }) as VoiceCallSummaryData & JsonObject }, requestId: `voice-summary:${data.callId}`,
  }, ctx);
  deps.refreshConversation(deps.target.conversationId);
}
export async function readVoiceCallTranscriptTurns(
  conv: Conversation, callId: string, redact: (text: string) => string, ctx: Context = BACKGROUND_CONTEXT,
): Promise<VoiceCallTranscriptTurn[]> {
  const clean = callId.trim();
  if (!clean) return [];
  const turns: VoiceCallTranscriptTurn[] = [];
  let cursor: Cursor | undefined;
  let scanned = 0;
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
    scanned += page.items.length;
    cursor = page.next;
  } while (cursor && scanned < 4_000);
  return turns;
}
