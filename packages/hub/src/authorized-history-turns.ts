import type { ConversationId, EntryId, EntryRecord, SubmissionId, Tx } from "@earendil-works/pi-durable";
import { isNonToolCallAssistantEntry } from "./assistant-proactive-guard.js";
import { authorizedTurn, signature, type AuthorizedText, type HistoryAccess, type HistorySourceAccess } from "./authorized-history-access.js";
import type { HistoryCandidate } from "./authorized-history-index.js";
import { startsTranscriptTurn, transcriptPrivacyTurns } from "./builtin-memory-entries.js";
import { KuloUserEntry, WorkspaceReceived } from "./chat-submissions.js";
import { asRecord } from "./core/validation.js";
import { isInternalAssignment } from "./execution-wait-guard.js";
import { RecoveryInput, RunFailureEntry } from "./run-failure-entry.js";
import { submissionLink } from "./conversation-links.js";
import { WorkerRelayEntry } from "./state.js";
import { matchesWorkerProjectGrant } from "./worker-project-scope.js";
import { readWorkspaceAuthor, WORKSPACE_REPLY } from "./workspace-context.js";
import { isParallelWorkspaceEntry, withoutParallelWorkspaceEntries } from "./workspace-memory-replay.js";

const PAGE = 128, MAX_TURN = 1024;
const uint = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;

// Privacy can be established later in the same turn. Decline a truncated
// turn and always pass the complete result through visibleTurn before use.
export async function referencedTurn(tx: Tx, target: EntryRecord, maxEntryId: EntryId) {
  const conversationId = target.conversationId;
  const previous = !startsTranscriptTurn(target) && await tx.scanEntries({
    conversationId, order: "descending", maxEntryId: (target.id - 1) as EntryId,
  }, 32);
  const first = previous ? previous.items.find(startsTranscriptTurn) : target;
  if (!first) return;
  const page = await tx.scanEntries({ conversationId, order: "ascending", minEntryId: first.id, maxEntryId }, 64);
  const t = transcriptPrivacyTurns(page.items)[0];
  if (!t || t.private || (page.next && t.to === page.items.length && !isNonToolCallAssistantEntry(page.items.at(-1)!))) return;
  const turn = page.items.slice(t.from, t.to);
  if (turn.some(e => e.id === target.id)) return turn;
}

// Dispatching a previously unaddressed receipt writes another user entry
// for model execution. A new id must never re-authorize the original text.
async function validReceipt(tx: Tx, ctx: HistoryAccess, source: HistorySourceAccess, input: EntryRecord) {
  if (!KuloUserEntry.is(input) || input.data.workspaceReceivedId === undefined) return true;
  const id = input.data.workspaceReceivedId;
  if (!uint(id, 1, +input.id - 1)) return false;
  const original = await tx.entry(id as EntryId);
  if (!original || original.conversationId !== input.conversationId || !WorkspaceReceived.is(original)
    || original.data.requestId !== input.data.requestId || original.data.text !== input.data.text) return false;
  return authorizedTurn(ctx, source, [{ ...original, kind: KuloUserEntry.kind }]).length > 0;
}

// A lane publishes only its public user input and signed answers here. The
// answer may arrive several pages after its request. Recheck the request at
// read time too, even if its id is below a new consent floor or in a gap.
async function parallelText(tx: Tx, ctx: HistoryAccess, source: HistorySourceAccess, entry: EntryRecord) {
  const scope = source.topic.collaboration;
  const data = asRecord(entry.data), author = readWorkspaceAuthor(data);
  if (!scope || scope.kind === "direct" || source.topic.id === "root") return [];
  if (KuloUserEntry.is(entry)) return await validReceipt(tx, ctx, source, entry) ? authorizedTurn(ctx, source, [entry]) : [];
  if (!author || !isNonToolCallAssistantEntry(entry) || !uint(data?.workspaceSourceEntryId, 1, +entry.id - 1)
    || (data.projectScope !== undefined && data.projectScope !== source.scope)) return [];
  const input = await tx.entry(data.workspaceSourceEntryId as EntryId);
  if (!input || (!KuloUserEntry.is(input) && !WorkspaceReceived.is(input)) || !await validReceipt(tx, ctx, source, input)) return [];
  const recipients = input.data.workspaceRecipients;
  if (readWorkspaceAuthor(input.data)?.id !== author.id && !(Array.isArray(recipients) && recipients.includes(author.id))) return [];
  // A queued display receipt is a source, never a second searchable input.
  const user = WorkspaceReceived.is(input) ? { ...input, kind: KuloUserEntry.kind } : input;
  return authorizedTurn(ctx, source, [user, entry]).filter(t => t.id === +entry.id && t.role === "assistant")
    .map(t => ({ ...t, start: +entry.id, sourceEntryId: +input.id }));
}

// A worker's report is a private input. A public answer can cover multiple
// messages or a legacy batch, so every source must still authorize it.
async function relayRows(tx: Tx, ctx: HistoryAccess, source: HistorySourceAccess, turn: readonly EntryRecord[]) {
  const marker = turn[0];
  if (!marker || !WorkerRelayEntry.is(marker) || marker.data.state !== "ready" || asRecord(marker.data)?.voiceReply) return [];
  const members = marker.data.combinedMembers ?? [marker.data];
  if (!Array.isArray(members) || members[0]?.ticketId !== marker.data.ticketId ||
      members[0]?.sourceEntryId !== marker.data.sourceEntryId) return [];
  const ids = new Set<number>();
  for (const member of members) {
    const t = member && ctx.state.tickets[member.ticketId];
    if (!t || t.id !== member.ticketId || isInternalAssignment(t) || t.originConversationId !== source.cid ||
        t.originTopicId !== source.topic.id || t.projectId !== source.topic.projectId || !matchesWorkerProjectGrant(ctx.projects, t) ||
        !member.sourceEntryId || member.sourceEntryId !== (t.memberExecution?.sourceEntryId ?? t.agentAssignment?.sourceEntryId)) return [];
    ids.add(member.sourceEntryId);
    if (t.executionRoute?.kind === "own") for (const id of t.executionRoute.sourceEntryIds) ids.add(id);
  }
  let rows: AuthorizedText[] | undefined;
  for (const id of ids) {
    if (!uint(id, 1, +marker.id - 1)) return [];
    const input = await tx.entry(id as EntryId);
    if (!input || input.conversationId !== source.cid || !KuloUserEntry.is(input) || !await validReceipt(tx, ctx, source, input)) return [];
    const original = await referencedTurn(tx, input, (+marker.id - 1) as EntryId);
    if (!original) return [];
    const allowed = authorizedTurn(ctx, source, [...original, ...turn]);
    if (!allowed.length) return [];
    if (!rows) rows = allowed;
    else {
      const visible = new Set(allowed.map(item => item.id));
      rows = rows.filter(item => item.role === "user" || visible.has(item.id));
    }
  }
  return rows ?? [];
}

// A group follow-up is a signed reply marker, never a second user message.
// Recheck the original request and intervening privacy flags on every read.
async function authorizedRows(tx: Tx, ctx: HistoryAccess, source: HistorySourceAccess, turn: readonly EntryRecord[]) {
  const marker = turn[0];
  if (marker && isParallelWorkspaceEntry(marker)) return turn.length === 1 ? parallelText(tx, ctx, source, marker) : [];
  if (marker && !await validReceipt(tx, ctx, source, marker)) return [];
  if (marker && WorkerRelayEntry.is(marker)) return relayRows(tx, ctx, source, turn);
  if (marker && RecoveryInput.is(marker)) {
    // Reauthorize the exact input and any later corrections. A control entry
    // must neither confer access nor become a second searchable user message.
    const { sourceMessageId: id, failureTaskId, through } = marker.data;
    if (!uint(id, 1, +marker.id - 1) || !uint(through, id, +marker.id - 1)) return [];
    const page = await tx.scanEntries({ conversationId: source.cid as ConversationId, minEntryId: id as EntryId,
      maxEntryId: through as EntryId, order: "ascending" }, 256);
    const input = page.items[0];
    if (page.next || !input || input.id !== id || !KuloUserEntry.is(input) || page.items.at(-1)?.id !== through) return [];
    const note = page.items.find(e => RunFailureEntry.is(e) && e.data.sourceMessageId === id && e.data.failureTaskId === failureTaskId);
    const proof = note && RunFailureEntry.is(note) && note.data.recovery;
    if (!proof || !proof.inputs.includes(id)) return [];
    const next = (await submissionLink(tx, source.cid, proof.owner)).next;
    const sub = next && await tx.submission(next as SubmissionId);
    if (!sub || sub.conversationId !== marker.conversationId || sub.entry !== marker.id) return [];
    for (const row of page.items) if (KuloUserEntry.is(row) && !authorizedTurn(ctx, source, [row]).length) return [];
    return authorizedTurn(ctx, source, [...page.items, ...turn]);
  }
  if (marker?.kind !== WORKSPACE_REPLY) return authorizedTurn(ctx, source, turn);
  const data = asRecord(marker.data), author = readWorkspaceAuthor(data);
  if (!author || !uint(data?.sourceEntryId, 1, +marker.id - 1) || data?.projectScope !== source.scope) return [];
  const page = await tx.scanEntries({
    conversationId: source.cid as ConversationId, minEntryId: data.sourceEntryId as EntryId,
    maxEntryId: (+marker.id - 1) as EntryId, order: "ascending",
  }, MAX_TURN);
  const primary = withoutParallelWorkspaceEntries(page.items);
  const user = primary[0];
  if (page.next || !user || user.id !== data.sourceEntryId || !KuloUserEntry.is(user)
    || primary.slice(1).some(e => KuloUserEntry.is(e)) || !await validReceipt(tx, ctx, source, user)) return [];
  return authorizedTurn(ctx, source, [...primary, ...turn]).filter(t => t.id > +marker.id && t.role === "assistant")
    .map(t => ({ ...t, start: +marker.id, author: author.name }));
}

// A retry or relay can have a recorded publication but no quotable answer.
// Keep the authorization proof separate from the text indexed for this turn.
export async function historyTurnView(tx: Tx, ctx: HistoryAccess, source: HistorySourceAccess, turn: readonly EntryRecord[]) {
  const rows = await authorizedRows(tx, ctx, source, turn);
  const marker = turn[0];
  const sourceEntryId = marker && (RecoveryInput.is(marker) ? marker.data.sourceMessageId :
    WorkerRelayEntry.is(marker) ? marker.data.sourceEntryId : undefined);
  const visible = marker && sourceEntryId !== undefined
    ? rows.filter(t => t.id > +marker.id && t.role === "assistant")
      .map(t => ({ ...t, start: +marker.id, sourceEntryId }))
    : rows;
  return { authorized: rows.length > 0, visible };
}

export async function visibleTurn(tx: Tx, ctx: HistoryAccess, source: HistorySourceAccess, turn: readonly EntryRecord[]) {
  return (await historyTurnView(tx, ctx, source, turn)).visible;
}

export async function currentText(tx: Tx, ctx: HistoryAccess, source: HistorySourceAccess, hit: HistoryCandidate) {
  if (source.version !== hit.version || hit.cid !== source.cid) return;
  const page = await tx.scanEntries({
    conversationId: hit.cid as ConversationId, minEntryId: hit.first_id as EntryId, maxEntryId: hit.last_id as EntryId, order: "ascending",
  }, MAX_TURN);
  if (page.next || page.items[0]?.id !== hit.first_id || page.items.at(-1)?.id !== hit.last_id) return;
  const turn = page.items.length === 1 ? page.items : withoutParallelWorkspaceEntries(page.items);
  const item = (await visibleTurn(tx, ctx, source, turn)).find(t => t.id === hit.eid);
  if (!item || signature(item) === hit.digest) return item;
  // Older caches did not include display names in the digest. Resolve the
  // author from the immutable entry after validating every other field.
  const { author, ...prior } = item;
  return author && signature(prior) === hit.digest ? item : undefined;
}

/** Each pass commits at most one bounded page and yields before reading the next.
 * If a turn crosses the page boundary, restart at its first entry to retain privacy context. */
export async function readPage(tx: Tx, ctx: HistoryAccess, s: HistorySourceAccess, last: number, head: number) {
  const query = { conversationId: s.cid as ConversationId, minEntryId: (last + 1) as EntryId, maxEntryId: head as EntryId, order: "ascending" as const };
  let page = await tx.scanEntries(query, PAGE);
  let primary = withoutParallelWorkspaceEntries(page.items);
  let turns = transcriptPrivacyTurns(primary);
  if (page.next && turns.length === 1 && primary[0] === page.items[0]) {
    page = await tx.scanEntries(query, MAX_TURN);
    primary = withoutParallelWorkspaceEntries(page.items);
    turns = transcriptPrivacyTurns(primary);
  }
  if (!page.items.length) throw new Error("History changed during indexing");
  const items: AuthorizedText[] = [];
  const breaks = new Set<number>();
  let interrupted = false;
  let end = page.items.at(-1)!;
  if (page.next && primary.length && !isNonToolCallAssistantEntry(primary.at(-1)!)) {
    const tail = turns.pop()!;
    const offset = page.items.indexOf(primary[tail.from]!);
    // At offset zero this is an overlong turn. Drop it as a whole instead
    // of repeatedly scanning it. Independent lane entries remain readable.
    if (offset > 0) end = page.items[offset - 1]!;
  }
  for (const turn of turns) {
    const visible = turn.private ? [] : await visibleTurn(tx, ctx, s, primary.slice(turn.from, turn.to));
    if (interrupted && visible.length) breaks.add(visible[0]!.id);
    interrupted = !visible.length;
    items.push(...visible);
  }
  if (primary.length !== page.items.length) {
    for (const entry of page.items) {
      if (entry.id > end.id) break;
      if (isParallelWorkspaceEntry(entry)) items.push(...await parallelText(tx, ctx, s, entry));
    }
    items.sort((a, b) => a.id - b.id);
  }
  return { items, next: +end.id, breaks };
}
