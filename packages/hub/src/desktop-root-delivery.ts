import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation, EntryId, Harness, SubmissionId, Tx } from "@earendil-works/pi-durable";
import type { ChatDisplayItem, FriendlyErrorKind } from "@kulo/protocol";
import { readConversationFact, type ConversationAttempt } from "./conversation-facts.js";
import { submissionLink } from "./conversation-links.js";
import { RecoveryInput, RunFailureEntry } from "./run-failure-entry.js";
import type { TopicEventListener } from "./hub-topic-manager.js";
import { KuloStateDoc } from "./state.js";
import { isNaturalForegroundUserTurnEntries } from "./work-handoff-parse.js";

type LocalHub = {
  harness: Harness; rootConversation: Conversation;
  subscribe(listener: Pick<TopicEventListener, "onTopicView">): () => void;
};
interface Delivery {
  status: ConversationAttempt["status"]; publicationCount: number;
  interruption?: FriendlyErrorKind | ConversationAttempt["timeout"] | "offline";
}
const upstream: Partial<Record<NonNullable<ConversationAttempt["signal"]>, Delivery["interruption"]>> = {
  connection_error: "offline", upstream_http_5xx: "gateway_unavailable",
  upstream_http_401: "auth", upstream_http_403: "forbidden", upstream_http_429: "rate_limit",
};

function outcome(last: ConversationAttempt): Delivery {
  const interruption = last.timeout ?? (last.signal && upstream[last.signal]);
  return { status: last.status, publicationCount: last.publications.length, ...(interruption ? { interruption } : {}) };
}

type Snapshot = { input?: number; retry?: { source: number; through: number }; visible: Set<number> };

async function ordinary(tx: Tx, root: Conversation["id"], id: number, visible: ReadonlySet<number>) {
  const entry = await tx.entry(id as EntryId);
  if (!entry || entry.conversationId !== root || !isNaturalForegroundUserTurnEntries([entry])) return;
  const fact = await readConversationFact(tx, +root, id);
  if (!fact || fact.status === "pending" || fact.status === "running" ||
      fact.attempts.some(a => a.publications.some(p => p.entryId <= id || !visible.has(p.entryId)))) return;
  const last = fact.attempts.at(-1);
  if (last && last.status === fact.status) return outcome(last);
}

// Only a reply or failure tied to an earlier input warrants checking the
// bounded post-start entries. A quote or matching message text is not proof.
function priorTurn(messages: ChatDisplayItem[], after: number) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.id <= after) continue;
    const source = m.role === "assistant" ? m.workspaceSourceMessageId :
      m.role === "system_note" && m.meta?.failureTaskId ? m.meta.sourceMessageId : undefined;
    if (typeof source === "number" && source > 0 && source <= after) return { source, through: m.id };
  }
}

async function resumed(tx: Tx, root: Conversation["id"], after: number,
  target: NonNullable<Snapshot["retry"]>, visible: ReadonlySet<number>) {
  const page = await tx.scanEntries({
    conversationId: root, minEntryId: (after + 1) as EntryId,
    maxEntryId: target.through as EntryId, order: "descending",
  }, 256);
  const marker = page.items.find(e => RecoveryInput.is(e) && e.data.sourceMessageId === target.source);
  if (!marker || !RecoveryInput.is(marker)) return;
  const { noteId, failureTaskId, sourceMessageId, through } = marker.data;
  if (noteId > after || through < after || through >= marker.id || sourceMessageId >= noteId) return;
  const note = await tx.entry(noteId as EntryId);
  if (!note || note.conversationId !== root || !RunFailureEntry.is(note) || !note.data.recovery ||
      note.data.sourceMessageId !== sourceMessageId || note.data.failureTaskId !== failureTaskId) return;

  // Follow the same receipt the Hub bound when admitting this continuation.
  const link = await submissionLink(tx, +root, note.data.recovery.owner);
  if (link.retryAfter !== through || !link.next) return;
  const next = await tx.submission(link.next as SubmissionId);
  if (!next || next.conversationId !== root || next.entry !== marker.id || (await submissionLink(tx, +root, +next.id)).next) return;
  const fact = await readConversationFact(tx, +root, sourceMessageId);
  const last = fact?.attempts.at(-1);
  if (!last || !fact || fact.attempts.length < 2 || last.status !== fact.status ||
      last.status === "running" || last.status === "pending" || last.status === "unknown" ||
      last.publications.some(p => p.entryId <= marker.id || !visible.has(p.entryId))) return;
  return outcome(last);
}

/** One new turn and optionally one targeted retry. No automatic replay, transcript output or synthetic input. */
export async function readDesktopRootDelivery(
  hub: LocalHub, signal: AbortSignal, report: (result: Delivery) => void, reportRetry?: (result: Delivery) => void,
) {
  if (signal.aborted) return;
  const root = hub.rootConversation.id;
  const after = await hub.harness.commit(async tx => Number(await tx.latestEntryId(root) ?? 0), BACKGROUND_CONTEXT);
  if (signal.aborted || hub.rootConversation.id !== root) return;
  let source: number | undefined, reading = false, stopped = false, reported = false;
  let queued: Snapshot | undefined;
  if (!after) reportRetry = undefined;
  const stop = () => {
    stopped = true;
    queued = undefined;
    unsubscribe();
    signal.removeEventListener("abort", stop);
  };
  const read = async (view: Snapshot) => {
    reading = true;
    try {
      const result = await hub.harness.commit(async tx => {
        if (stopped) return;
        const topic = (await tx.doc(KuloStateDoc))?.topics?.root;
        if (!topic || topic.archived || topic.deletedAt != null || topic.conversationId !== +root) return;
        return {
          direct: !reported && view.input ? await ordinary(tx, root, view.input, view.visible) : undefined,
          retry: reportRetry && view.retry ? await resumed(tx, root, after, view.retry, view.visible) : undefined,
        };
      }, BACKGROUND_CONTEXT);
      if (stopped || signal.aborted) return;
      if (!result || hub.rootConversation.id !== root) return stop();
      if (result.direct && !reported) {
        reported = true;
        report(result.direct);
      }
      if (result.retry && reportRetry && !stopped) {
        reportRetry(result.retry);
        reportRetry = undefined;
      }
      if (reported && !reportRetry) stop();
    } catch {
      stop();
      console.warn("无法核实本次回复的交付记录。");
    } finally {
      reading = false;
      const next = queued;
      queued = undefined;
      if (next && !stopped) void read(next);
    }
  };
  const unsubscribe = hub.subscribe({
    onTopicView(topic, messages, live, cid) {
      if (topic !== "root" || stopped) return;
      if (cid !== Number(root) || hub.rootConversation.id !== root) return stop();
      if (live.busy) return;
      if (!reported) source ??= messages.find(m => m.role === "user" && m.id > after && !m.delivery)?.id;
      const retry = reportRetry && priorTurn(messages, after);
      if ((!source || reported) && !retry) return;
      const visible = new Set(messages.filter(m => m.id > after && m.role === "assistant").map(m => m.id));
      // A final projection may arrive while we are reading a pending one.
      // Retain only IDs and the most recent visibility, never the transcript.
      const view = { input: source, retry, visible };
      if (reading) queued = view;
      else void read(view);
    },
  });
  signal.addEventListener("abort", stop, { once: true });
}
