import type { ConversationId, EntryId, EntryRecord, Tx } from "@earendil-works/pi-durable";
import type { ExecutionContextGrant as Grant, TicketRecord } from "@kulo/protocol";
import { historyAccess, historyView, signature, type AuthorizedText } from "./authorized-history-access.js";
import { referencedTurn, visibleTurn } from "./authorized-history-turns.js";
import { transcriptPrivacyTurns } from "./builtin-memory-entries.js";
import { KuloUserEntry } from "./chat-submissions.js";
import { KuloHttpError } from "./core/errors.js";
import { executionHistoryPolicy } from "./execution-context-grant.js";
import { historyQuery } from "./history-relevance.js";
import { historyReadLimit, historyReadPage } from "./history-read-page.js";
import { isWorkerRelayOriginCurrent } from "./scheduler-relay.js";
import { KuloStateDoc } from "./state.js";
import { BuiltinMemoryDoc, historySearchEnabled } from "./summary-source-doc.js";
import { memberTicketInScope } from "./workspace-binding.js";
import { workspaceMemoryForExecution } from "./workspace-memory-grant.js";
import { isParallelWorkspaceEntry, withoutParallelWorkspaceEntries } from "./workspace-memory-replay.js";
import { workspaceTicketSource } from "./workspace-ticket-source.js";

type Ticket = Readonly<TicketRecord>;
type Data = Record<string, unknown>;

function denied(): never {
  throw new KuloHttpError(403, "execution_context_denied", "此任务无权读取该上下文，或来源已失效。");
}

function invalid(): never {
  throw new KuloHttpError(400, "invalid_execution_context", "recall 或 history_search 需要 query，history_read 使用检索返回的 ref，可选 offset 和 limit。");
}

function queryOf(args: Data) {
  if (Object.keys(args).some(k => k !== "action" && k !== "query") ||
      typeof args.query !== "string" || !args.query.trim() || args.query.includes("\0") || args.query.length > 1024) invalid();
  return args.query.trim();
}

function readRange(args: Data, inlineTextBytes?: number) {
  const { ref, offset = 0, limit } = args;
  if (Object.keys(args).some(k => !["action", "ref", "offset", "limit"].includes(k)) ||
      typeof ref !== "string" || !ref.trim() || ref.length > 128 ||
      typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 ||
      (limit !== undefined && (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > historyReadLimit(6000, inlineTextBytes)))) invalid();
  return { ref, offset, limit };
}

function mergeGrant(previous: Grant | undefined, next: Grant): Grant {
  const result: Grant = {
    records: [...new Set([...(previous?.records ?? []), ...next.records])],
    shared: [...new Set([...(previous?.shared ?? []), ...next.shared])],
  };
  const history = [...(previous?.history ?? []), ...(next.history ?? [])];
  if (history.length) result.history = [...new Map(history.map(r => [r.cid + ":" + r.entryId, r])).values()];
  return result;
}

async function historyWindow(tx: Tx, ticket: Ticket, redact: (s: string) => string, ids?: readonly number[]) {
  const route = ticket.executionRoute, member = ticket.memberExecution, origin = ticket.originConversationId;
  if (!member || !origin || ticket.executionVersion !== "member-v2" || member.mode !== "self" || member.memberId !== member.authorId ||
      route?.kind !== "own" || route.version !== 1 || !Array.isArray(route.sourceEntryIds) || !route.sourceEntryIds.length ||
      !route.sourceEntryIds.every(id => Number.isSafeInteger(id) && id > 0)) denied();
  const access = await historyAccess(tx, { active: () => true, shared: () => true, redact });
  if (!historySearchEnabled(access.memory) || access.memory.pendingRevokeAll) denied();
  // The current speaker can change as a background task runs. Use the frozen
  // member's participation in the public source, never the active chat actor.
  const st = access.state, group = member.scope !== "private";
  if (!memberTicketInScope(st, ticket)) denied();
  const publicSource = group ? await workspaceTicketSource(tx, st, ticket) : undefined;
  if (group && !publicSource) denied();
  const cid = publicSource?.groupCid ?? origin;
  const { here, readers } = historyView(access, cid, "conversation", "owner");
  if (here.topic.id !== ticket.originTopicId || here.topic.archived || here.topic.archivedFromRoot ||
      here.topic.collaboration?.enabled === false || !readers.includes(member.memberId)) denied();
  const parentId = here.topic.collaboration?.parentId;
  if (parentId) {
    const parent = st.topics?.[parentId];
    if (!parent || parent.deletedAt != null || parent.archived || !(parent.collaboration?.members ?? ["kulo"]).includes(member.memberId)) denied();
  }
  const boundary = publicSource?.sourceEntryId ?? Math.min(...route.sourceEntryIds);
  const current = await tx.entry(boundary as EntryId);
  if (!current || +current.conversationId !== cid || (!group && !KuloUserEntry.is(current))) denied();
  const floor = Math.max(here.floor, access.memory.historyFloors?.[cid] ?? 0);
  const policy = await executionHistoryPolicy(tx, ticket, cid);
  const rows: AuthorizedText[] = [];
  if (ids) {
    for (const id of ids) {
      if (!Number.isSafeInteger(id) || id <= floor || id >= boundary) denied();
      const entry = await tx.entry(id as EntryId);
      if (!entry || !KuloUserEntry.is(entry) || +entry.conversationId !== cid) denied();
      const turn = isParallelWorkspaceEntry(entry) ? [entry] : await referencedTurn(tx, entry, (boundary - 1) as EntryId);
      const row = turn && (await visibleTurn(tx, access, here, turn)).find(r => r.role === "user" && r.id === id);
      if (!row) denied();
      rows.push(row);
    }
    return { rows, truncated: false, policy, here };
  }
  if (boundary <= floor + 1) return { rows, truncated: false, policy, here };
  // Only scan entries preceding the task. Authorize complete turns, including
  // privacy flags recorded after the user's message. Never return assistant
  // drafts, tool calls, attachment contents, or nested quotation snapshots.
  const page = await tx.scanEntries({
    conversationId: cid as ConversationId, minEntryId: (floor + 1) as EntryId,
    maxEntryId: (boundary - 1) as EntryId, order: "descending",
  }, 256);
  const entries = [...page.items].reverse();
  const primary = withoutParallelWorkspaceEntries(entries);
  async function append(turn: readonly EntryRecord[]) {
    const first = turn[0];
    if (!first || !KuloUserEntry.is(first)) return;
    const user = (await visibleTurn(tx, access, here, turn)).find(row => row.role === "user" && row.id === +first.id);
    if (user) rows.push(user);
  }
  for (const { from, to, private: hidden } of transcriptPrivacyTurns(primary)) {
    if (!hidden) await append(primary.slice(from, to));
  }
  if (primary !== entries) for (const e of entries) if (isParallelWorkspaceEntry(e)) await append([e]);
  return { rows: rows.sort((a, b) => b.id - a.id), truncated: !!page.next, policy, here };
}

/** Called before captureDelegation freezes the executor binding. Only actual
 * earlier user messages from this conversation can supply context. */
export async function bindExecutionContextInTx(
  tx: Tx, ticket: TicketRecord, entryIds: readonly number[], redact: (s: string) => string,
): Promise<string[]> {
  if (!Array.isArray(entryIds) || entryIds.length > 16 || !ticket.memberExecution || ticket.delegation) denied();
  if (!entryIds.length) return [];
  const ids = [...new Set(entryIds)].sort((a, b) => a - b);
  const { rows, policy, here } = await historyWindow(tx, ticket, redact, ids);
  const revision = (await tx.doc(BuiltinMemoryDoc)).historyConsent!.revision;
  ticket.memberExecution.memoryGrant = mergeGrant(ticket.memberExecution.memoryGrant, {
    records: [], shared: [], history: rows.map(r => ({ cid: here.cid, entryId: r.id, policy, revision, scope: here.scope })),
  });
  return rows.map(r => r.text);
}

/** Read and pin in a single Hub commit. The adapter supplies an authenticated
 * worker snapshot and the active memory service, never caller-supplied ids. */
export async function readExecutionContextInTx(tx: Tx, expected: Ticket, args: Data, redact: (s: string) => string, inlineTextBytes?: number) {
  const st = await tx.doc(KuloStateDoc);
  const ticket = st.tickets[expected.id], member = ticket?.memberExecution;
  if (!ticket || !member || member.version !== 1 || ticket.executionVersion !== "member-v2" ||
      ticket.executionRoute?.version !== 1 || ticket.executionRoute.kind !== expected.executionRoute?.kind ||
      ticket.executionRoute.revision !== expected.executionRoute.revision ||
      ticket.status !== "running" || ticket.waiting || ticket.cleanupPending ||
      ticket.schedule || member.previewOnly || ticket.parentTicketId || ticket.workerConversationId !== expected.workerConversationId ||
      st.conversationToTicket[ticket.workerConversationId] !== ticket.id || !st.slots.holders.includes(ticket.id) ||
      !await isWorkerRelayOriginCurrent(tx, expected)) denied();
  const memory = await tx.doc(BuiltinMemoryDoc);
  if (!memory.enabled || memory.unverifiedReplica || memory.pendingRevokeAll) denied();
  if (args.action === "recall") {
    const { text, grant } = workspaceMemoryForExecution(st, member.memberId, queryOf(args), true);
    if (grant) ticket.executionContextGrant = mergeGrant(ticket.executionContextGrant, grant);
    return { kind: "authorized_work_preferences", text: redact(text) };
  }
  if (args.action === "history_read") {
    const read = readRange(args, inlineTextBytes);
    const link = ticket.executionContextGrant?.history?.find(h => signature([h.policy, h.cid, h.entryId]) === read.ref);
    if (!link) denied();
    const { rows } = await historyWindow(tx, ticket, redact, [link.entryId]);
    const hit = rows[0]!;
    if (read.offset > hit.text.length) invalid();
    return historyReadPage(hit.text, read, inlineTextBytes, (text, end) => ({
      kind: "historical_user_text", ref: read.ref, text, total: hit.text.length, nextOffset: end < hit.text.length ? end : null,
    }));
  }
  if (args.action !== "history_search") invalid();
  const query = queryOf(args).normalize("NFKC").toLowerCase();
  const { rows, truncated, policy, here } = await historyWindow(tx, ticket, redact);
  const refOf = (id: number) => signature([policy, here.cid, id]);
  const groups = historyQuery(query)?.groups ?? [];
  const hits = rows.filter(r => {
    const s = r.text.normalize("NFKC").toLowerCase();
    return s.includes(query) || (groups.length > 0 && groups.every(words => words.some(w => s.includes(w))));
  });
  const selected = hits.slice(0, 8);
  if (selected.length) {
    ticket.executionContextGrant = mergeGrant(ticket.executionContextGrant, {
      records: [], shared: [], history: selected.map(r => ({
        cid: here.cid, entryId: r.id, policy, revision: memory.historyConsent!.revision, scope: here.scope,
      })),
    });
  }
  return {
    kind: "historical_user_text", truncated: truncated || selected.length < hits.length,
    results: selected.map(r => ({ ref: refOf(r.id), excerpt: r.text.slice(0, 320), total: r.text.length, at: r.createdAt })),
  };
}
