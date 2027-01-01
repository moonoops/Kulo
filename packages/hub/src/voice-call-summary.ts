import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Conversation, ConversationId, Cursor, Harness, JsonObject } from "@earendil-works/pi-durable";
import { redactSecrets, type TicketRecord, type VoiceCallMember, type VoiceCallTranscriptTurn } from "@kulo/protocol";
import type { Transcript } from "./voice-call-contract.js";
import { compact } from "./core/validation.js";
import { isWorkerRelayCommitted, isWorkerRelayOriginCurrent, workerRelayKey } from "./scheduler-relay.js";
import { KuloStateDoc } from "./state.js";
import { ticketVoiceRoute } from "./voice-delivery.js";
import { formatLocalIsoTimestamp } from "./turn-aborted.js";
import type { VoiceCallSummaryInput } from "./voice-calls.js";
import { buildVoiceBrief, type VoiceBriefInput } from "./voice-brief.js";
import {
  VoiceCallClusterTracker, VoiceCallSummaryEntry, formatVoiceCallSummaryText, type VoiceCallSummaryData,
} from "./voice-call-projection.js";
import { VoiceTranscriptEntry, voiceTranscriptEvidence, voiceTranscriptSpeaker, type VoiceTranscriptData } from "./voice-transcripts.js";
export { persistVoiceFact } from "./voice-facts.js";
export { VoiceCallSummaryEntry, formatVoiceCallSummaryText, type VoiceCallSummaryData };

export async function canAnnounceTicketUpdate(harness: Pick<Harness, "commit">, expected: Readonly<TicketRecord>) {
  const { finalRelay, runEpoch } = expected;
  const receipt = finalRelay?.runEpoch === runEpoch ? finalRelay : undefined;
  // Terminal results must have won the asynchronous delivery claim. Inline replies already have a speaker.
  if (receipt ? receipt.state !== "submitted" : expected.latestReport?.state !== "progress" || expected.finalRelayPending) return false;
  return harness.commit(async (tx) => {
    const t = (await tx.doc(KuloStateDoc)).tickets[expected.id];
    if (!t || t.status !== expected.status || t.runEpoch !== runEpoch || workerRelayKey(t) !== workerRelayKey(expected)) return false;
    // The delegated reply returns to the originating call after review, never as a raw ticket broadcast.
    if (await ticketVoiceRoute(tx, t)) return false;
    if (receipt) return t.finalRelay?.state === "submitted" && isWorkerRelayCommitted(tx, t.id, receipt.key);
    return t.status === "running" && isWorkerRelayOriginCurrent(tx, expected);
  }, BACKGROUND_CONTEXT);
}

export interface ResolvedVoiceConversation { conversation: Conversation; conversationId: number; topicId: string; archived: boolean }

const clampInt = (v: number) => (!Number.isFinite(v) || v <= 0 ? 0 : Math.floor(v));
const cleanId = (v: string, redact: (t: string) => string, max: number) =>
  redact(redactSecrets(v)).replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, max);

export function buildVoiceCallSummaryData(
  input: {
    callId: string; callGroupId?: string; durationMs: number; turnCount: number; playback?: VoiceCallSummaryInput["playback"];
    delegatedTicketIds?: readonly string[]; startedAt: number; endedAt: number;
  } & VoiceBriefInput & VoiceCallMember,
  redact: (text: string) => string,
): VoiceCallSummaryData {
  const delegatedTicketIds = [...new Set(
    (input.delegatedTicketIds ?? []).map((r) => (typeof r === "string" ? cleanId(r, redact, 160) : "")).filter(Boolean),
  )].slice(0, 64);
  const startedAt = clampInt(input.startedAt);
  const callGroupId = typeof input.callGroupId === "string" ? cleanId(input.callGroupId, redact, 240) : "";
  return {
    callId: cleanId(input.callId, redact, 240) || "voice_call",
    ...(input.targetAgentId && { targetAgentId: input.targetAgentId }),
    ...(input.targetAgentName && { targetAgentName: cleanId(input.targetAgentName, redact, 160) }),
    ...(callGroupId ? { callGroupId } : {}),
    durationMs: clampInt(input.durationMs),
    ...(input.playback ? { playback: input.playback } : {}),
    turnCount: clampInt(input.turnCount), delegatedTicketIds, startedAt, endedAt: Math.max(startedAt, clampInt(input.endedAt)),
    ...buildVoiceBrief(input, redact),
  };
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
    target: ResolvedVoiceConversation; event: Transcript; callId: string;
    callGroupId?: string; projectScope?: string | null; video?: boolean;
    processUserText: (text: string) => Promise<string>; redact: (text: string) => string;
    refreshConversation: (conversationId: number) => void;
    recordTopicActivity: (topicId: string, preview: { preview: string; at?: number }, conversationId: number) => void;
  },
  ctx: Context = BACKGROUND_CONTEXT,
): Promise<boolean> {
  const { target, event: ev, callId } = deps;
  if (!ev.final) return false;
  const text = deps.redact(redactSecrets(ev.role === "user" && !ev.incomplete ? await deps.processUserText(ev.text) : deps.redact(ev.text))).trim();
  if (!text) return false;
  const createdAt = Date.now();
  const cleanGroupId = typeof deps.callGroupId === "string" ? cleanId(deps.callGroupId, deps.redact, 240) : "";
  const data: VoiceTranscriptData = compact({
    callId: deps.redact(redactSecrets(callId)), callGroupId: cleanGroupId || undefined,
    targetAgentId: ev.targetAgentId, targetAgentName: ev.targetAgentName && cleanId(ev.targetAgentName, deps.redact, 160),
    role: ev.role, text, createdAt, video: deps.video, itemId: ev.id || undefined, incomplete: ev.incomplete ? true : undefined,
  });
  const medium = deps.video ? "视频通话" : "语音通话";
  const speaker = voiceTranscriptSpeaker(ev.role, target.topicId !== "root", data.targetAgentName);
  const evidence = voiceTranscriptEvidence(ev.role);
  await target.conversation.submit({
    type: "write",
    entry: {
      kind: VoiceTranscriptEntry.kind,
      data: compact({ ...data, projectScope: deps.projectScope }) as VoiceTranscriptData & JsonObject,
      model: ev.incomplete ? [] : [{ role: "user", content: `[KULO_VOICE_CONTEXT: ${formatLocalIsoTimestamp(createdAt).iso} ${speaker}在${medium}中说（${evidence}）]\n${text}`, timestamp: createdAt }],
    },
    ...(ev.id ? { requestId: `voice-transcript:${callId}:${ev.role}:${ev.id}` } : {}),
  }, ctx);
  deps.refreshConversation(target.conversationId);
  if (!target.archived) deps.recordTopicActivity(target.topicId, { preview: medium, at: createdAt }, target.conversationId);
  return true;
}
export async function persistVoiceCallSummary(
  deps: { harness: Harness; target: ResolvedVoiceConversation; input: VoiceCallSummaryInput; redact: (text: string) => string; refreshConversation: (conversationId: number) => void },
  ctx: Context = BACKGROUND_CONTEXT,
): Promise<void> {
  const st = await deps.harness.snapshot(KuloStateDoc, ctx);
  const candidates = deps.input.hadDelegations && st?.tickets
    ? Object.values(st.tickets).filter((t) => t.originConversationId === deps.target.conversationId
      && t.createdAt >= deps.input.startedAt && t.createdAt <= deps.input.endedAt)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
    : [];
  const fromState = deps.input.targetAgentId && candidates.length ? await deps.harness.commit(async tx => {
    const ids: string[] = [];
    for (const t of candidates) if ((await ticketVoiceRoute(tx, t))?.callId === deps.input.callId) ids.push(t.id);
    return ids;
  }, ctx) : candidates.map(t => t.id);
  const data = buildVoiceCallSummaryData({
    ...deps.input, topicId: deps.target.topicId, delegatedTicketIds: [...deps.input.delegatedTicketIds, ...fromState],
  }, deps.redact);
  if (!data.turnCount && !data.delegatedTicketIds.length && (deps.input.hadDelegations || data.brief)) data.hasActivity = true;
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
  const tracker = new VoiceCallClusterTracker();
  const collected: Array<{ callId: string; turn: VoiceCallTranscriptTurn }> = [];
  let cursor: Cursor | undefined;
  let scanned = 0;
  do {
    const page = await conv.entries({ order: "ascending" }, 200, cursor, ctx);
    for (const e of page.items) {
      tracker.push(e);
      if (!VoiceTranscriptEntry.is(e)) continue;
      const cid = typeof e.data.callId === "string" ? e.data.callId.trim() : "";
      if (!cid) continue;
      const text = redact(redactSecrets(String(e.data.text ?? ""))).trim();
      if (text) {
        collected.push({
          callId: cid,
          turn: compact({
            id: typeof e.data.itemId === "string" && e.data.itemId ? e.data.itemId : undefined,
            targetAgentId: e.data.targetAgentId, targetAgentName: e.data.targetAgentName,
            role: e.data.role === "assistant" ? ("assistant" as const) : ("user" as const), text,
            createdAt: typeof e.data.createdAt === "number" && Number.isFinite(e.data.createdAt) ? e.data.createdAt : undefined,
            incomplete: e.data.incomplete === true ? (true as const) : undefined,
          }),
        });
      }
    }
    scanned += page.items.length;
    cursor = page.next;
  } while (cursor && scanned < 4_000);
  const matchedIds = tracker.resolveClusterIds(clean);
  return collected.filter((c) => matchedIds.has(c.callId)).map((c) => c.turn);
}
