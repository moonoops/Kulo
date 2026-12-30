import { groupOutcome, submissionLink } from "./conversation-links.js";
import * as D from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { GROUP_CONTEXT_PREFIX, isRealUserEntry, MEMORY_TOOL_ECHO_SKIP_NAMES, MemoryContextEntry, messageUsesTool } from "./builtin-memory-entries.js";
import { KuloUserEntry, WorkspaceReceived } from "./chat-submissions.js";
import { asRecord, compact } from "./core/validation.js";
import { safeSliceEnd, safeSliceStart } from "./rawrag-chunker.js";
import type { KuloDurableState as State, WorkspacePassage } from "./state.js";
import { formatLocalIsoTimestamp, TurnAbortedEntry } from "./turn-aborted.js";
import { WORKSPACE_REPLY } from "./workspace-context.js";
import { inlineWorkspaceResult } from "./workspace-assignment.js";
import { hasOpenWorkspaceWork } from "./workspace-ticket-source.js";
import { assistantConflict } from "./topic-assistant.js";
import { publishedText, restricted, workspacePublicScope, type PublicWorkspaceScope } from "./workspace-public-scope.js";
import type { WorkspaceRun, WorkspaceWake } from "./workspace-run-state.js";
import { workspaceTopic } from "./workspace-topic.js";
import { recordWorkspaceChange, workspaceWatches, workspaceWatchId, workspaceWatchRef, workspaceWatchCursor, workspaceWatchTarget } from "./workspace-watch.js";

export { recordWorkspaceChange };

export function clipWorkspaceText(text: string, limit = 900) {
  if (text.length <= limit) return text;
  // Questions and proposed next steps often follow a long table.
  const head = Math.floor(limit * 0.4);
  return text.slice(0, safeSliceEnd(text, head)) + "…" + text.slice(safeSliceStart(text, text.length - limit + head + 1));
}

export function publicWorkspaceText(text: string, redact: (s: string) => string) {
  return P.redactSecrets(P.redactSensitiveText(redact(text)));
}

export type PublicWorkspaceMessage = {
  id: number; at?: string; timestamp?: number; from: string; authorId?: string;
  to?: string; in_reply_to?: number; text: string;
};

// Resolve attribution and reply links once for both the group reader and
// pre-selection routing. A quoted snapshot is never a new source of text.
export async function publicWorkspaceMessages(scope: PublicWorkspaceScope, omit?: number, wake = false) {
  const rows: PublicWorkspaceMessage[] = [];
  const visible = new Set<number>();
  for (const e of scope.entries) {
    const time = asRecord(e.data)?.createdAt ?? e.model?.[0]?.timestamp;
    const timestamp = typeof time === "number" && time > 0 ? time : undefined;
    const base = { id: +e.id, timestamp, at: timestamp ? formatLocalIsoTimestamp(timestamp).iso : undefined };
    if (KuloUserEntry.is(e) || WorkspaceReceived.is(e)) {
      if (+e.id === omit || e.data.workspaceReceivedId) continue;
      const q = await scope.request(+e.id);
      if (!q) continue;
      const names = q.recipients.flatMap(id => scope.member(id)?.name ?? []);
      const to = names.length ? names.join(", ") : q.author?.name;
      const parent = e.data.replyTo?.messageId;
      rows.push({ ...base, from: "user", to, text: q.text, in_reply_to: parent && visible.has(parent) ? parent : undefined });
    } else {
      const a = await scope.answer(e);
      if (!a || !wake && a.sourceEntryId === omit) continue;
      rows.push({ ...base, from: a.from, authorId: a.authorId, in_reply_to: a.sourceEntryId, text: a.text });
    }
    visible.add(+e.id);
  }
  return rows;
}

type PublicRequest = {
  id: number; ref: string; cursor: number; memberId: string; member: string; executorId?: string;
  request: string; status: string; update?: string;
};

// Link activity to its public request and independently validate the last
// published update. No task prompt, worker report or private note is read.
export async function publicWorkspaceRequests(
  scope: PublicWorkspaceScope, st: Readonly<State>, cid: number, omit?: number, memberId?: string,
) {
  const requests = new Map<string, PublicRequest>();
  const active = async (id: number, member: string, status: string, executor?: string) => {
    if (!id || (id === omit && member === memberId)) return;
    const q = await scope.request(id, member), actor = scope.member(member);
    if (!q || !actor) return;
    const ref = workspaceWatchRef(id, member), cursor = workspaceWatchCursor(st, cid, ref);
    const update = cursor ? await scope.update(cursor, id, member) : undefined;
    if (cursor && !update) return;
    const executorId = executor && executor !== member ? scope.member(executor)?.id : undefined;
    requests.set(ref, { id, ref, cursor, status, member: actor.name, memberId: member, executorId, request: q.text, update });
  };
  for (const row of st.workspaceInbox?.[cid] ?? []) {
    if (row.entryId === omit) break;
    if ((row.assistantRevision ?? 0) !== scope.revision || (row.projectScope ?? null) !== scope.project) continue;
    for (const id of row.selected) await active(row.entryId, id, "accepted");
  }
  for (const w of workspaceWatches(st, cid)) await active(w.sourceEntryId, w.memberId, "waiting");
  for (const w of st.workspaceWakes ?? []) {
    if (w.groupCid === cid && w.revision === scope.revision) await active(w.sourceEntryId, w.memberId, "accepted");
  }
  for (const t of await scope.tickets()) await active(t.sourceEntryId, t.memberId, t.status, t.executorId);
  for (const [key, r] of Object.entries(st.workspaceRuns ?? {})) {
    if (r.groupCid !== cid || r.failed || r.stopped) continue;
    if (+key !== cid && (st.workspaceLanes?.[key]?.groupCid !== cid || !workspaceTopic(st, +key))) continue;
    await active(r.sourceEntryId, r.memberId, "running");
  }
  return [...requests.values()];
}

// Member-specific subscriptions and notes never enter the public transcript.
export async function groupContext(
  tx: D.Tx, st: State, cid: number, memberId: string, project: string | null, redact: (s: string) => string,
  omit?: number, wake?: WorkspaceWake, passages?: readonly WorkspacePassage[],
) {
  const scope = await workspacePublicScope(tx, st, cid, passages && omit
    ? { before: omit, memberId, lookup: !!passages.length } : memberId);
  if (!scope || scope.project !== project) {
    if (wake) throw assistantConflict();
    return "";
  }
  const clip = (s: string) => clipWorkspaceText(publicWorkspaceText(s, redact));
  const messages = await publicWorkspaceMessages(scope, omit, !!wake);
  const recent = messages.slice(-12)
    .map(({ id, at, from, to, in_reply_to, text }) => ({ id, at, from, to, in_reply_to, text: clip(text) }));
  const related = [];
  let remaining = 3600;
  for (const { id, offset, length, preview } of passages ?? []) {
    if (!remaining) break;
    const row = messages.find(r => r.id === id);
    if (!row) continue;
    const raw = publicWorkspaceText(row.text, redact);
    const start = safeSliceStart(raw, offset), end = safeSliceEnd(raw, Math.min(raw.length, start + Math.min(length, remaining)));
    const text = preview ? clipWorkspaceText(raw, Math.min(length, remaining)) : raw.slice(start, end);
    if (!text || recent.some(r => r.id === id && r.text.includes(text))) continue;
    related.push({ id, from: row.from, at: row.at, in_reply_to: row.in_reply_to, text, truncated: text.length < raw.length || undefined });
    remaining -= text.length;
  }
  const requests = (await publicWorkspaceRequests(scope, st, cid, omit, memberId)).slice(-12)
    .map(({ ref, cursor, status, member, request, update }) => ({ ref, cursor, status, member, request: clip(request), update: update && clip(update) }));
  const watches = workspaceWatches(st, cid);
  const target = async (ref: string) => {
    const parsed = workspaceWatchTarget(ref);
    if (parsed && await scope.request(parsed.id, parsed.member)) return parsed;
  };
  const note = (s?: string) => s && scope.textAllowed(s) ? clip(s) : undefined;
  const watching = [];
  for (const w of watches) if (w.memberId === memberId) {
    const q = await scope.request(w.sourceEntryId, memberId);
    if (q && await target(w.ref)) watching.push({ watch_id: workspaceWatchId(w), ref: w.ref, request: clip(q.text), note: note(w.note) });
  }
  let change;
  if (wake) {
    const upstream = await target(wake.ref);
    if (!upstream || wake.groupCid !== cid || wake.memberId !== memberId || wake.sourceEntryId !== omit ||
      wake.revision !== scope.revision || !await scope.request(wake.sourceEntryId, memberId)) throw assistantConflict();
    const cursor = workspaceWatchCursor(st, cid, wake.ref);
    const update = cursor >= wake.cursor && await scope.update(cursor, upstream.id, upstream.member);
    if (!update) throw assistantConflict();
    change = { ref: wake.ref, cursor, update: clip(update), note: note(wake.note) };
  }
  if (!recent.length && !requests.length && !watching.length && !change) return "";
  const body = JSON.stringify({ recent, requests, related: related.length ? related : undefined, watching, change });
  return GROUP_CONTEXT_PREFIX + body;
}

export async function publishRun(
  tx: D.Tx, st: State, cid: number, r: WorkspaceRun, author: P.WorkspaceAuthor, turn: string | undefined,
  failed: boolean, redact: (text: string) => string,
) {
  const source = await tx.entry(r.sourceEntryId as D.EntryId);
  const input = await tx.submission(r.submissionId as D.SubmissionId);
  if (!source || source.conversationId !== r.groupCid || input?.conversationId !== cid) return;
  const group = r.groupCid as D.ConversationId;
  const since = input.entry ?? source.id;
  let expected = input.answer;
  const external = input.type === "write" ? (await submissionLink(tx, cid, +input.id)).outcomes.at(-1) : undefined;
  if (external) {
    const answer = external?.answerSubmission && await tx.submission(external.answerSubmission as D.SubmissionId);
    if (answer && answer.type === "write" && answer.status === "done" && answer.conversationId === cid) expected = answer.entry;
  }
  let reply: D.EntryRecord | undefined, hidden = false;
  // A long run may put sensitive tool calls several pages before its answer.
  // Ignore unrelated public contributions while tracing this run.
  for (let cursor: D.Cursor | undefined; ;) {
    if (!expected || expected <= since) break;
    const page = await tx.scanEntries({ conversationId: cid as D.ConversationId, minEntryId: since, maxEntryId: expected, order: "descending" }, 128, cursor);
    for (const e of page.items) {
      if (asRecord(e.data)?.workspaceParallel || asRecord(e.data)?.memberUpdate || WorkspaceReceived.is(e)) continue;
      if (e.id === expected && !asRecord(e.data)?.dispatchOnly && publishedText(e)) reply = e;
      if (restricted(e) || MemoryContextEntry.is(e) || e.model?.some(m => messageUsesTool(m, MEMORY_TOOL_ECHO_SKIP_NAMES))) hidden = true;
    }
    if (!page.next || !page.items.length || (hidden && reply)) break;
    cursor = page.next;
  }
  const text = !r.stopped && !failed && reply && publishedText(reply);
  const waits = workspaceWatches(st, r.groupCid).some(w => w.memberId === r.memberId && w.sourceEntryId === r.sourceEntryId)
    || st.workspaceWakes?.some(w => w.groupCid === r.groupCid && w.memberId === r.memberId && w.sourceEntryId === r.sourceEntryId);
  const open = await hasOpenWorkspaceWork(tx, st, r.groupCid, r.sourceEntryId, r.memberId);
  if (!text && (waits || open) && !r.stopped && !failed) return;
  let cursor = reply?.id;
  if (text && group !== cid) {
    const row = await tx.appendEntry(group, { kind: D.AssistantEntry.kind, data: compact({
      workspaceAuthor: author, workspaceParallel: true, workspaceSourceEntryId: r.sourceEntryId, workspaceTurnId: turn,
      workspaceText: redact(text), createdAt: Date.now(), projectScope: asRecord(source.data)?.projectScope ?? null,
      excludeFromMemory: hidden || undefined, workspacePartial: reply?.model?.[0]?.role === "assistant" && reply.model[0].stopReason === "length" || undefined,
    }) as unknown as D.JsonObject });
    cursor = row.id;
  }
  const problem = r.stopped ? "已停止" : failed ? "回复失败" : "本轮已结束";
  if (!text) {
    cursor = (await tx.appendEntry(group, { kind: "kulo.workspace.ended", data: {
      workspaceSourceEntryId: r.sourceEntryId, reason: problem, createdAt: Date.now(),
    } })).id;
  }
  const failure = external?.reason ?? (failed ? "member_failed" : "no_publication");
  await groupOutcome(tx, +group, r.sourceEntryId, author.id, cursor ? +cursor : undefined,
    text ? undefined : r.stopped ? "aborted" : failure, external);
  if (cursor) recordWorkspaceChange(st, +group, r.memberId, r.sourceEntryId, +cursor, !waits && !open);
}

export async function answeredWorkspaceTurn(tx: D.Tx, cid: D.ConversationId, source: D.EntryId, cursor: number, directResult: boolean) {
  let answered = false;
  for (let pageCursor: D.Cursor | undefined; ;) {
    const page = await tx.scanEntries({ conversationId: cid, order: "descending", minEntryId: source }, 64, pageCursor);
    for (const e of page.items) {
      if (asRecord(e.data)?.workspaceParallel) continue;
      if (TurnAbortedEntry.is(e)) return false;
      if (e.kind === WORKSPACE_REPLY) return answered && asRecord(e.data)?.sourceEntryId === Number(source) && asRecord(e.data)?.cursor === cursor;
      if (isRealUserEntry(e)) return answered && e.id === source && cursor === 0;
      const m = D.AssistantEntry.is(e) && !asRecord(e.data)?.memberUpdate && e.model?.[0];
      if (m && m.role === "assistant" && !["error", "aborted", "toolUse"].includes(m.stopReason)) {
        const text = m.content.map(b => b.type === "text" ? b.text : "").join("\n").trim();
        if (directResult && text && (m.stopReason !== "stop" || !inlineWorkspaceResult(text))) return false;
        if (text) answered = true;
      }
    }
    if (!page.next || !page.items.length) return false;
    pageCursor = page.next;
  }
}
