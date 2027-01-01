import * as D from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import {
  MEMORY_TOOL_ECHO_SKIP_NAMES, MemoryContextEntry, marksPrivateHealthTurn, messageUsesTool, transcriptPrivacyTurns,
} from "./builtin-memory-entries.js";
import { projectScope } from "./chat-project-scope.js";
import { KuloUserEntry, WorkspaceReceived } from "./chat-submissions.js";
import { asRecord } from "./core/validation.js";
import { hasAppleHealthPrivateMarkers } from "./living-summary.js";
import { nativeMemoryScopeInTx } from "./native-memory-scope.js";
import { findMatchingForgottenTerm } from "./personality.js";
import { forgottenForScope, PersonalityDoc } from "./personality-doc.js";
import { echoesForgottenPreference } from "./preference-replay.js";
import { KuloProjectsDoc } from "./projects.js";
import { type KuloDurableState as State, WorkerRelayEntry } from "./state.js";
import { BuiltinMemoryDoc, historySearchEnabled } from "./summary-source-doc.js";
import { readWorkspaceAuthor, workspaceMember, WORKSPACE_INTERRUPTED, WORKSPACE_REPLY } from "./workspace-context.js";
import { isParallelWorkspaceEntry, visibleWorkspaceText } from "./workspace-memory-replay.js";
import { workspaceDirectories } from "./workspace-rules.js";
import { isGroupParticipant } from "./workspace-system-agents.js";
import { workspaceTicketOpen, workspaceTicketSource } from "./workspace-ticket-source.js";

export function publishedText(e: D.EntryRecord) {
  if (e.kind === "kulo.content_publication" && asRecord(e.data)?.assignmentDelivery) {
    const text = asRecord(e.data)?.fallbackText;
    return typeof text === "string" ? visibleWorkspaceText(text).trim() : undefined;
  }
  if (!D.AssistantEntry.is(e)) return;
  const m = e.model?.[0], saved = asRecord(e.data)?.workspaceText;
  const text = typeof saved === "string" && isParallelWorkspaceEntry(e) ? saved.trim()
    : m?.role === "assistant" && ["length", "stop"].includes(m.stopReason) && !m.content.some(b => b.type === "toolCall")
      ? m.content.flatMap(b => b.type === "text" ? [b.text] : []).join("\n").trim() : "";
  const visible = visibleWorkspaceText(text).trim();
  return visible && !P.isSilentCoordinatorReplyText(visible) ? visible : undefined;
}
export function restricted(e: D.EntryRecord) {
  const data = asRecord(e.data);
  return !!(data?.excludeFromMemory || data?.privateContext || data?.relayRequestIds || marksPrivateHealthTurn(e));
}
const idOf = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const publicId = (e: D.EntryRecord) => {
  const data = asRecord(e.data);
  if (KuloUserEntry.is(e)) return data?.workspaceReceivedId ?? +e.id;
  if (e.kind === WORKSPACE_REPLY) return data?.workspaceReceivedId ?? data?.sourceEntryId;
  if (WorkerRelayEntry.is(e)) return data?.workspaceSourceEntryId;
};

// The owner may select a published passage in a direct chat. Apply the
// same source revocations and privacy masks without granting the group a
// history reader for that conversation.
export async function workspaceTextGuard(tx: D.Tx, topic: P.TopicSummary, project: string | null) {
  const cid = topic.conversationId;
  const memory = await tx.doc(BuiltinMemoryDoc);
  if (memory.unverifiedReplica || memory.pendingRevokeAll) return;
  const grant = memory.historyConsent?.grants[cid];
  const floor = Math.max(memory.historyFloors?.[cid] ?? 0, grant?.floor ?? 0,
    grant && (!grant.selected || grant.scope !== project) ? grant.through : 0);
  const stamp = await nativeMemoryScopeInTx(tx);
  const forgotten = forgottenForScope(await tx.doc(PersonalityDoc), topic.projectId ?? null);
  const textAllowed = (s: string) => !!s.trim() && !s.includes("\0") && !hasAppleHealthPrivateMarkers(s)
    && !s.split(/\r?\n/).some(P.isInternalCoordinatorPromptText) && !s.startsWith('{"type":"kulo.ui.action"')
    && !findMatchingForgottenTerm(s.replace(/\s+/g, " "), forgotten);
  const allowed = (e: D.EntryRecord) => {
    const data = asRecord(e.data);
    return +e.conversationId === cid && +e.id > floor && !grant?.gaps?.some(([a, b]) => +e.id > a && +e.id <= b)
      && !memory.preferences?.revokedSources?.[cid + ":" + e.id] && !restricted(e)
      && (data?.projectScope === undefined || data.projectScope === project)
      && (data?.memoryScope === undefined || data.memoryScope === stamp)
      && (data?.apiMemoryScope === undefined || data.apiMemoryScope === stamp);
  };
  return { allowed, textAllowed, forgotten };
}

// Before selection there is no member identity. The Hub can read the public
// group up to the triggering receipt, never a member's direct chat or lane.
type RoutingReader = { before: number; lookup: boolean; memberId?: string };
export async function workspacePublicScope(tx: D.Tx, st: Readonly<State>, cid: number, reader: string | RoutingReader) {
  const topic = st.topics?.[st.conversationToTopic?.[cid] ?? ""], group = topic?.collaboration;
  if (!topic || topic.conversationId !== cid || topic.deletedAt != null || topic.archived || topic.archivedFromRoot
    || topic.id === "root" || !group || group.kind === "direct" || group.enabled === false) return;
  const parent = group.parentId ? st.topics?.[group.parentId] : undefined;
  const member = (id: string) => group.members.includes(id) && (group.kind !== "item" ||
    parent && parent.deletedAt == null && !parent.archived && (parent.collaboration?.members ?? ["kulo"]).includes(id))
    ? workspaceMember(st, id) : undefined;
  const routing = typeof reader !== "string" ? reader : undefined;
  if (typeof reader === "string" ? !member(reader) : !group.members.some(id => isGroupParticipant(st, id) && member(id))) return;
  const projects = await tx.doc(KuloProjectsDoc);
  if (group.directories?.length) workspaceDirectories(group.directories, projects);
  const project = projectScope(topic, projects);
  const guard = await workspaceTextGuard(tx, topic, project);
  if (!guard) return;
  const { allowed, textAllowed, forgotten } = guard;
  if (routing) {
    if (routing.memberId && (!isGroupParticipant(st, routing.memberId) || !member(routing.memberId))) return;
    if (!idOf(routing.before)) return;
    const trigger = await tx.entry(routing.before as D.EntryId);
    if (!trigger || (!WorkspaceReceived.is(trigger) && !KuloUserEntry.is(trigger)) || trigger.data.workspaceReceivedId
      || !allowed(trigger) || (trigger.data.projectScope ?? null) !== project) return;
    if (routing.lookup && !historySearchEnabled(await tx.doc(BuiltinMemoryDoc))) return;
  }
  // Join pages before classifying turns. A tool call and its answer can be
  // on opposite sides of any page boundary. Do not resolve orphaned sources
  // outside the inspected window on behalf of a routing model.
  const entries: D.EntryRecord[] = [];
  let cursor: D.Cursor | undefined;
  const limit = routing?.lookup ? 480 : 80;
  do {
    const page = await tx.scanEntries({ conversationId: cid as D.ConversationId, order: "descending",
      ...(routing && { maxEntryId: (routing.before - 1) as D.EntryId }) }, 80, cursor);
    entries.push(...page.items);
    cursor = page.next;
  } while (cursor && entries.length < limit);
  entries.reverse();
  const cache = new Map<number, D.EntryRecord>(entries.map(e => [+e.id, e]));
  async function load(id: number) {
    if (!idOf(id) || (routing && !cache.has(id))) return;
    const e = cache.get(id) ?? await tx.entry(id as D.EntryId);
    if (e && +e.conversationId === cid) { cache.set(id, e); return e; }
  }

  // Only the primary execution has model/tool rows in this conversation.
  // Other members' receipts or completed mirrors cannot change that speaker.
  const hidden = new Set<number>();
  const owners = new Map<number, { id: number; author: P.WorkspaceAuthor }>();
  // An initially unaddressed receipt acquires its recipient only at
  // admission. Subsequent handoffs are signed by a separate reply marker.
  const admitted = new Map<number, Set<string>>();
  function associate(rows: readonly D.EntryRecord[]) {
    const primary = rows.filter(e => !isParallelWorkspaceEntry(e) && !WorkspaceReceived.is(e) && !asRecord(e.data)?.memberUpdate);
    for (const turn of transcriptPrivacyTurns(primary)) {
      const first = primary[turn.from]!, last = primary[turn.to - 1]!, part = primary.slice(turn.from, turn.to);
      const author = readWorkspaceAuthor(first.data);
      const id = publicId(first);
      if (!idOf(id)) continue;
      if (turn.private || !part.every(allowed)) { hidden.add(id); continue; }
      if (author && (first.kind === WORKSPACE_REPLY || (KuloUserEntry.is(first) && id < +first.id))) {
        if (!admitted.has(id)) admitted.set(id, new Set());
        admitted.get(id)!.add(author.id);
      }
      if (author && D.AssistantEntry.is(last) && !part.some(e => MemoryContextEntry.is(e)
        || e.model?.some(m => messageUsesTool(m, MEMORY_TOOL_ECHO_SKIP_NAMES)))) owners.set(+last.id, { id, author });
    }
  }
  associate(entries);
  async function request(id: number, recipient?: string) {
    const e = await load(id);
    if (!e || (!KuloUserEntry.is(e) && !WorkspaceReceived.is(e)) || hidden.has(id) || !allowed(e)
      || (e.data.projectScope ?? null) !== project || (typeof e.data.requestId === "string" && e.data.requestId.startsWith("kulo:"))
      || typeof e.data.text !== "string" || !textAllowed(e.data.text)) return;
    const receiptId = e.data.workspaceReceivedId;
    if (receiptId !== undefined) {
      if (!idOf(receiptId) || receiptId >= id) return;
      const receipt = await load(receiptId);
      if (!receipt || !WorkspaceReceived.is(receipt) || !allowed(receipt) || hidden.has(receiptId)
        || receipt.data.text !== e.data.text || (receipt.data.projectScope ?? null) !== project) return;
    }
    const author = readWorkspaceAuthor(e.data);
    const recipients = Array.isArray(e.data.workspaceRecipients)
      ? e.data.workspaceRecipients.filter((v): v is string => typeof v === "string") : [];
    if (!recipients.length && WorkspaceReceived.is(e)) {
      if (recipient && !admitted.has(id) && id < +(entries[0]?.id ?? 0)) {
        const rows = await tx.scanEntries({ conversationId: cid as D.ConversationId, minEntryId: e.id, order: "ascending" }, 80);
        associate(rows.items);
        if (hidden.has(id)) return;
      }
      recipients.push(...admitted.get(id) ?? []);
    }
    if (recipient && (!member(recipient) || (author?.id !== recipient && !recipients.includes(recipient)
      && !admitted.get(id)?.has(recipient)
      && !st.workspaceInbox?.[cid]?.some(q => q.entryId === id && q.selected.includes(recipient))))) return;
    return { text: e.data.text, author, recipients };
  }
  async function answer(e: D.EntryRecord, fallback = false) {
    const data = asRecord(e.data);
    if (data?.detachedReview || data?.dispatchOnly) return;
    const text = publishedText(e);
    if (!text || !allowed(e) || !textAllowed(text)) return;
    let owner = owners.get(+e.id);
    const author = readWorkspaceAuthor(e.data);
    if (isParallelWorkspaceEntry(e) || data?.memberUpdate) {
      const id = data?.workspaceSourceEntryId;
      if (!idOf(id) || id >= +e.id || !author) return;
      if (data?.assignmentDelivery && e.kind === "kulo.content_publication") {
        const recipient = asRecord(data.assignmentDelivery)?.recipient;
        if (recipient !== "kulo") return;
        const q = await request(id, recipient);
        if (!q || !member(author.id) || echoesForgottenPreference(q.text, text, forgotten)) return;
        return { text, sourceEntryId: id, recipient, authorId: author.id, from: author.name };
      }
      let receiver = author;
      if (data?.memberUpdate) {
        const t = typeof data.ticketId === "string" && st.tickets[data.ticketId];
        if (!t || !t.memberExecution || t.memberExecution.memberId !== author.id || t.runEpoch !== data.runEpoch) return;
        const source = await workspaceTicketSource(tx, st, t);
        const actor = member(t.memberExecution.authorId);
        if (!actor || source?.groupCid !== cid || source.sourceEntryId !== id) return;
        receiver = actor;
      }
      owner = { id, author: receiver };
    } else if (!owner && fallback && !routing) {
      const rows = await tx.scanEntries({ conversationId: cid as D.ConversationId, maxEntryId: e.id, order: "descending" }, 256);
      associate(rows.items.slice().reverse());
      owner = owners.get(+e.id);
    }
    if (!owner || (author && !data?.memberUpdate && author.id !== owner.author.id)) return;
    const q = await request(owner.id, owner.author.id);
    if (!q || echoesForgottenPreference(q.text, text, forgotten)) return;
    return { text, sourceEntryId: owner.id, recipient: owner.author.id,
      authorId: author?.id ?? owner.author.id, from: author?.name ?? owner.author.name };
  }
  async function update(cursor: number, id: number, recipient: string) {
    const e = await load(cursor);
    if (!e || !idOf(id) || id >= cursor || !allowed(e)) return;
    if (e.kind === "kulo.workspace.ended" || e.kind === WORKSPACE_INTERRUPTED) {
      const d = asRecord(e.data);
      if ((d?.workspaceSourceEntryId ?? d?.workspaceReceivedId) !== id || !await request(id, recipient)) return;
      const s = e.kind === WORKSPACE_INTERRUPTED ? d?.text : d?.reason;
      return typeof s === "string" && textAllowed(s) ? s : undefined;
    }
    const a = await answer(e, true);
    return a?.sourceEntryId === id && a.recipient === recipient ? a.text : undefined;
  }
  async function tickets() {
    const out = [];
    for (const t of Object.values(st.tickets)) {
      const origin = t.originConversationId, m = t.memberExecution;
      if (!origin || !m || (st.workspaceLanes?.[origin]?.groupCid ?? origin) !== cid || !workspaceTicketOpen(t)
        || t.status === "pausing" || m.scope === "private" || (routing && (m.sourceEntryId ?? 0) >= routing.before)) continue;
      const source = await workspaceTicketSource(tx, st, t);
      if (source?.groupCid !== cid || source.projectScope !== project || !await request(source.sourceEntryId, m.authorId)) continue;
      const status = t.status === "waiting" || t.status === "blocked" ? t.status : t.status === "queued" ? "accepted" : "running";
      out.push({ sourceEntryId: source.sourceEntryId, memberId: m.authorId, executorId: m.memberId, status });
    }
    return out;
  }
  return { entries, truncated: !!cursor, project, revision: topic.assistantRevision ?? 0, member, textAllowed, request, answer, update, tickets };
}

export type PublicWorkspaceScope = NonNullable<Awaited<ReturnType<typeof workspacePublicScope>>>;
