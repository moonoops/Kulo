import { createHash, randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { AssistantEntry, InboxDoc, SystemEntry, defineDoc, type ConversationId, type EntryId, type EntryRecord, type Harness, type JsonObject, type Tx } from "@earendil-works/pi-durable";
import type { SpeechSegment } from "@kulo/protocol";
import { compact } from "./core/validation.js";
import { authorityEpoch, contextAuthorityStampInTx, publicationMemoryScopeInTx } from "./native-memory-scope.js";
import { KuloSettingsDoc } from "./settings.js";
import { KuloStateDoc } from "./state.js";
import { ContentPublicationEntry, KuloUserEntry, type ContentPublicationData } from "./ui-cards.js";
import { extractUserEntryPlainText, isNaturalForegroundUserTurnEntries } from "./work-handoff-parse.js";
import { allowsSpeechInput, parseSpeech, readSpeech, requestsLiteralSpeech } from "./speech-format.js";
import { readWorkspaceAuthor } from "./workspace-context.js";

type Cursor = { generation: number; groupId?: string; index?: number };
export const SpeechCursor = defineDoc<Cursor & JsonObject>({
  kind: "kulo.speech", version: 1, scope: "conversation", history: "latest", fork: "initial",
  initial: () => ({ generation: 0 }), checkpointWhen: () => true,
});

/** Called inside the same commit as acceptance of a user submission or explicit stop. */
export async function invalidateSpeechInTx(tx: Tx, cid: number) {
  const cursor = await tx.doc(SpeechCursor, cid as ConversationId);
  cursor.generation++;
  delete cursor.groupId;
  delete cursor.index;
}

export type SpeechHost = {
  harness: Harness;
  refresh: () => void;
  voice: () => unknown | Promise<unknown>;
};
type SpeechDraft = {
  cid: ConversationId;
  speech: SpeechSegment;
  tail: string[];
  responseId: number;
  generation: number;
  scope: string;
  voiceHash: string;
};
export type SpeechAnswer = { text: string; draft?: SpeechDraft };

function singleMessagePreference(voice: unknown) {
  const soul = Array.isArray(voice) ? voice.find(d => d.file?.toLowerCase() === "soul.md")?.text
    : (voice as { soul?: string } | undefined)?.soul;
  return typeof soul === "string" && /(?:只(?:用|发|回|要)(?:我)?(?:一|1)(?:条|句)|禁止分条|不要分条|\b(?:one|single) (?:message|reply) (?:only|at a time)\b)/iu.test(soul);
}
const digest = (data: unknown) => createHash("sha256").update(JSON.stringify(data) ?? "").digest("hex");
async function scope(tx: Tx, cid: ConversationId) {
  const state = await tx.doc(KuloStateDoc);
  const topic = state.topics?.root;
  if (!topic || topic.conversationId !== Number(cid) || state.conversationToTopic?.[String(cid)] !== "root"
    || topic.deletedAt != null || topic.archived || (topic.collaboration &&
      (topic.collaboration.kind !== "direct" || topic.collaboration.members.length !== 1 || topic.collaboration.members[0] !== "kulo"))) return;
  const settings = await tx.doc(KuloSettingsDoc);
  const stamp = authorityEpoch(await contextAuthorityStampInTx(tx, Number(cid)));
  return digest([stamp, topic.projectId, topic.assistantRevision, settings.revisions.model, settings.revisions.identity]);
}

/** Capture the input and authority fence before the first message can be exposed. */
export async function prepareSpeech(host: SpeechHost, id: number, inputIds: readonly number[], text: string, eligible: boolean): Promise<SpeechAnswer> {
  const cid = id as ConversationId;
  const plain = { text: parseSpeech(text, false).first };
  if (!inputIds.length) return plain;
  const voice = await host.voice();
  const voiceHash = digest(voice);
  return host.harness.commit(async tx => {
    const entries = await Promise.all(inputIds.map(i => tx.entry(i as EntryId)));
    if (!entries.every((e): e is EntryRecord => !!e && e.conversationId === cid)) return plain;
    const inputs = entries.map(extractUserEntryPlainText);
    const last = await tx.latestEntryId(cid);
    const newest = last ? await tx.entry(last) : undefined;
    if (inputs.some(requestsLiteralSpeech)) return { text };
    if (!eligible || singleMessagePreference(voice) || !isNaturalForegroundUserTurnEntries(entries)
      || !entries.every(e => KuloUserEntry.is(e) && !e.data.attachments?.length && !e.data.agentDispatchIntent?.targets.length && !e.data.replyTo)
      || inputs.some(input => !allowsSpeechInput(input))
      || (Number(last) !== inputIds.at(-1) && (!newest || !SystemEntry.is(newest)))) return plain;
    const parsed = parseSpeech(text, true);
    if (!parsed.tail.length) return plain;
    const current = await scope(tx, cid);
    if (!current) return plain;
    if ((await tx.doc(InboxDoc, cid)).items.length) return plain;
    const cursor = await tx.doc(SpeechCursor, cid);
    cursor.groupId = randomUUID();
    cursor.index = 0;
    return {
      text: parsed.first,
      draft: { cid, speech: { groupId: cursor.groupId, index: 0, kind: "reply" as const },
        tail: parsed.tail, responseId: inputIds.at(-1)!, generation: cursor.generation, scope: current, voiceHash },
    };
  }, BG);
}

type Queue = { timer?: ReturnType<typeof setTimeout>; stopped: boolean };
const queues = new WeakMap<Harness, Map<ConversationId, Queue>>();
export function closePendingSpeech(harness: Harness) {
  const entries = queues.get(harness);
  if (entries) for (const q of entries.values()) {
    q.stopped = true;
    clearTimeout(q.timer);
  }
  queues.delete(harness);
}

/** A queue is process-local. The cursor has no draft text or count. Losing this
 * queue is safe because only individually useful, nonessential replies split. */
export function publishAfterFirst(host: SpeechHost, draft: SpeechDraft, first: EntryId) {
  const { harness } = host;
  const { cid, speech, tail } = draft;
  const entries = queues.get(harness) ?? new Map<ConversationId, Queue>();
  queues.set(harness, entries);
  const prev = entries.get(cid);
  if (prev) { prev.stopped = true; clearTimeout(prev.timer); }
  const queue: Queue = { stopped: false };
  entries.set(cid, queue);
  const stop = () => { if (entries.get(cid) === queue) entries.delete(cid); };

  const deliver = async (index: number, previous: EntryId) => {
    if (queue.stopped || digest(await host.voice()) !== draft.voiceHash) return stop();
    const next = await harness.commit(async tx => {
      const cursor = await tx.doc(SpeechCursor, cid);
      if (cursor.generation !== draft.generation || cursor.groupId !== speech.groupId || cursor.index !== index - 1
        || await tx.latestEntryId(cid) !== previous || (await tx.doc(InboxDoc, cid)).items.length || await scope(tx, cid) !== draft.scope) return;
      const prior = await tx.entry(previous);
      if (!prior || prior.conversationId !== cid) return;
      const head = AssistantEntry.is(prior) ? prior.model?.[0] : undefined;
      const marker = readSpeech(prior.data) ?? readSpeech(head);
      if (marker?.groupId !== speech.groupId || marker.index !== index - 1) return;
      const at = ContentPublicationEntry.is(prior) ? prior.data.createdAt : head?.timestamp;
      const createdAt = Date.now();
      if (typeof at === "number" && createdAt <= at) return;
      const text = tail[index - 1]!;
      const projectScope = (await tx.doc(KuloStateDoc)).topics?.root?.projectId ?? null;
      const memoryScope = await publicationMemoryScopeInTx(tx);
      if (queue.stopped) return;
      const entry = await tx.appendEntry(ContentPublicationEntry, cid, {
        data: compact({ fallbackText: text, createdAt, responseId: draft.responseId, speech: { ...speech, index },
          parts: [{ type: "markdown", text, partId: `speech:${speech.groupId}:${index}` }],
          projectScope, memoryScope, workspaceAuthor: readWorkspaceAuthor(prior.data),
        }) as unknown as ContentPublicationData & JsonObject,
      });
      cursor.index = index;
      return entry.id;
    }, BG);
    if (next == null || queue.stopped) return stop();
    host.refresh();
    if (index < tail.length) schedule(index + 1, next);
    else stop();
  };
  function schedule(index: number, previous: EntryId) {
    const wait = Math.min(900, 350 + tail[index - 1]!.length * 9);
    queue.timer = setTimeout(() => {
      void deliver(index, previous).catch(() => {
        stop();
        if (!queue.stopped) console.warn("[Kulo] Could not commit a pending chat segment.");
      });
    }, wait);
    queue.timer.unref?.();
  }
  schedule(1, first);
}
