import * as D from "@earendil-works/pi-durable";
import { inferenceReceipt, type InferenceReceipt } from "./background-observation.js";
import { hubInterval, occupiedToolMs, type GenerationClock, type HubTiming } from "./runtime-observation.js";
export type ConversationFactStatus = "pending" | "running" | "published" | "partial" | "stopped" | "failed" | "unknown";
export type ConversationPublication = { entryId: number; kind: "text" | "attachment"; createdAt?: number };
const sandboxFailures = [
  "BATCH_ACCESS_DENIED", "BATCH_INVALID_ARGUMENTS", "BATCH_LIMIT_EXCEEDED",
  "BATCH_TIMEOUT", "BATCH_CANCELLED", "BATCH_EXECUTION_FAILED",
] as const;
export type ToolEvidence = {
  kind: "command" | "file" | "sandbox" | "dispatch" | "history" | "memory" | "other";
  ok: number; failed: number; blockedBy?: "read_device_mismatch" | "command_device_mismatch";
  guidance?: import("./env-routing-policy.js").DeviceMismatchGuidance;
  sourceFree?: true;
  failedWith?: typeof sandboxFailures[number];
};
export type ConversationAttempt = {
  timing?: HubTiming;
  model?: import("./runtime-observation.js").ModelObservation;
  path: "builtin" | "acp" | "group"; status: ConversationFactStatus; reason?: string; authorId?: string;
  publications: ConversationPublication[]; toolCount: number; toolErrors: number;
  signal?: ReturnType<typeof failureSignal>;
  stage?: string; timeout?: "first_response_timeout" | "idle_timeout" | "total_timeout";
  startedAt?: number; finishedAt?: number; version?: string;
  tools?: ToolEvidence[]; evidenceTruncated?: true;
};
export type ConversationFact = { status: ConversationFactStatus; attempts: ConversationAttempt[]; routing?: InferenceReceipt };
import { failureSignal, RunFailureEntry } from "./run-failure-entry.js";
import { KuloUserEntry, WorkspaceReceived } from "./chat-submissions.js";
import { groupLink, inputSubmission, PendingExternalInputs, publicGroupSource, submissionLink } from "./conversation-links.js";
import { InputWindowDoc } from "./conversation-input-doc.js";
import { asRecord, compact } from "./core/validation.js";
import { readSpeech } from "./speech-format.js";
import { readWorkspaceAuthor } from "./workspace-context.js";
import { publishedText } from "./workspace-public-scope.js";
import { ContentPublicationEntry } from "./ui-cards.js";
import { KuloStateDoc } from "./state.js";
import { cloneDurable } from "./ticket-card-view.js";

const terminalReason = (reason: string): ConversationFactStatus =>
  reason === "aborted" ? "stopped" : reason === "no_publication" || reason === "external_result_unknown" ? "unknown" : "failed";
const attempt = (path: ConversationAttempt["path"], authorId?: string): ConversationAttempt =>
  compact({ path, status: "unknown" as const, authorId, publications: [] as ConversationPublication[], toolCount: 0, toolErrors: 0 });
const publication = (entry: D.EntryRecord, kind: ConversationPublication["kind"]) => {
  const at = asRecord(entry.data)?.createdAt ?? entry.model?.[0]?.timestamp;
  return compact({ entryId: +entry.id, kind, createdAt: typeof at === "number" ? at : undefined });
};

// A response id is display grouping, not proof of an answer. Only inspect
// the exact answer chosen by the settled submission or publication commit.
async function answerAt(tx: D.Tx, a: ConversationAttempt, cid: D.ConversationId, id: number, before: number,
  clock?: GenerationClock, receivedAt?: number) {
  if (id >= before) return;
  const entry = await tx.entry(id as D.EntryId);
  if (!entry || entry.conversationId !== cid || !publishedText(entry)) return;
  const data = asRecord(entry.data), msg = entry.model?.[0];
  const speech = readSpeech(data) ?? readSpeech(msg);
  if (data?.memberUpdate || data?.privateHealth || data?.privateContext || data?.relayRequestIds ||
      data?.detachedReview || data?.dispatchOnly || (speech && speech.kind !== "reply")) return;
  const author = readWorkspaceAuthor(data);
  if (author) a.authorId = author.id;
  a.publications.push(publication(entry, "text"));
  a.status = data?.workspacePartial || (msg?.role === "assistant" && msg.stopReason === "length") ? "partial" : "published";
  if (speech) {
    const count = data?.speechCount ?? asRecord(msg)?.speechCount;
    const tail = await tx.scanEntries({ conversationId: cid, minEntryId: (id + 1) as D.EntryId, order: "ascending" }, 2);
    for (const p of tail.items) {
      const segment = readSpeech(p.data);
      if (p.id >= before || !ContentPublicationEntry.is(p) || segment?.groupId !== speech.groupId ||
          segment.index !== a.publications.length || segment.kind !== "reply") break;
      a.publications.push(publication(p, "text"));
    }
    if (typeof count !== "number" || a.publications.length < count) a.status = "partial";
  }
  a.stage = "publication";
  a.finishedAt ??= a.publications.at(-1)?.createdAt;
  // A model timestamp may be the start of generation on a different clock.
  // Only the exact completed Durable task bounds this publication on the Hub.
  if (!clock || entry.byTaskId !== clock.task) return;
  const task = await tx.task(entry.byTaskId);
  if (!task || task.conversationId !== cid || task.kind !== D.GenerationTask.definition.name || task.state.status !== "terminal"
    || task.state.outcome.status !== "completed" || asRecord(task.state.outcome.result)?.entryId !== id) return;
  if (hubInterval(clock.responseAt, task.endedAt) === undefined) return;
  a.startedAt = task.startedAt;
  a.finishedAt = task.endedAt;
  const plain = !speech && msg?.role === "assistant" && !data?.workspacePartial
    && publishedText(entry) === msg.content.flatMap(m => m.type === "text" ? [m.text] : []).join("\n").trim();
  a.timing = compact({ ...a.timing, afterModelMs: hubInterval(clock.responseAt, task.endedAt),
    firstBodyMs: plain && hubInterval(clock.bodyAt, clock.responseAt) !== undefined ? hubInterval(receivedAt, clock.bodyAt) : undefined,
    hubSettledMs: a.status === "published" ? hubInterval(receivedAt, task.endedAt) : undefined });
}

type Sub = NonNullable<Awaited<ReturnType<D.Tx["submission"]>>>;
async function builtinAttempt(tx: D.Tx, s: Sub, author: string | undefined, before: number, receivedAt?: number, collectionMs?: number) {
  const a = attempt("builtin", author);
  const { model, clock } = await submissionLink(tx, s.conversationId, s.id);
  if (model) { a.model = cloneDurable(model); a.version = model.version; }
  if (model || collectionMs !== undefined) a.timing = compact({ collectionMs, contextMs: clock?.contextMs, modelMs: model?.elapsedMs });
  if (s.status === "queued") a.status = "pending";
  if (s.status === "placed") a.status = "running";
  if (s.status === "unanswered") {
    a.status = terminalReason(s.reason);
    a.reason = s.reason;
  }
  if (s.answer) await answerAt(tx, a, s.conversationId, +s.answer, before, clock, receivedAt);
  return a;
}

// Classify registered capabilities, never model-supplied text, arguments or output.
const kinds = new Map<string, ToolEvidence["kind"]>([
  ["bash", "command"], ["read", "file"], ["write", "file"], ["edit", "file"], ["kulo_dispatch", "dispatch"],
  ["kulo_batch_read", "sandbox"], ["kulo_history_read", "history"], ["kulo_history_search", "history"],
  ["kulo_memory", "memory"], ["kulo_memory_retain", "memory"], ["kulo_memory_recall", "memory"],
]);
function recordTool(a: ConversationAttempt, name: string, failed: boolean, details: unknown) {
  const kind = kinds.get(name) ?? "other";
  const data = asRecord(details), code = data?.code;
  const blockedBy = failed && ((kind === "file" && code === "read_device_mismatch")
    || (name === "bash" && code === "command_device_mismatch")) ? code : undefined;
  const guidance = (blockedBy === "command_device_mismatch" && data?.guidance === "source_free_compute")
    || (blockedBy === "read_device_mismatch" && data?.guidance === "verify_device_and_directory") ? data.guidance : undefined;
  const sourceFree = kind === "sandbox" && data?.sourceFree === true ? true : undefined;
  const failedWith = failed && kind === "sandbox" ? sandboxFailures.find(c => c === code) : undefined;
  const tools = a.tools ??= [];
  let bucket = tools.find(t => t.kind === kind && t.blockedBy === blockedBy
    && t.guidance === guidance && t.sourceFree === sourceFree && t.failedWith === failedWith);
  if (!bucket) {
    bucket = compact<ToolEvidence>({ kind, ok: 0, failed: 0, blockedBy, guidance, sourceFree, failedWith });
    tools.push(bucket);
  }
  a.toolCount++;
  if (failed) { a.toolErrors++; bucket.failed++; }
  else bucket.ok++;
}

async function sameRun(tx: D.Tx, e: D.EntryRecord, owner: Sub): Promise<boolean> {
  const s = await inputSubmission(tx, e);
  if (!s) return false;
  if (s.id === owner.id || (owner.answer && s.answer === owner.answer)) return true;
  return s.type === "write" && (await submissionLink(tx, +s.conversationId, +s.id)).owner === owner.id;
}

async function scanEvidence(
  tx: D.Tx, input: D.EntryRecord, a: ConversationAttempt, before: number, after: number,
  owner?: Sub, first = +input.id,
) {
  // A second input may be in the same run. Stop counting tool calls once we
  // can no longer prove ownership. Attachments have their own exact receipt.
  const end = Math.min(before, a.publications[0]?.entryId ?? before);
  if (end <= after + 1) return;
  const page = await tx.scanEntries({ conversationId: input.conversationId, order: "ascending",
    minEntryId: (after + 1) as D.EntryId, maxEntryId: (end - 1) as D.EntryId }, 256);
  if (page.next) a.evidenceTruncated = true;
  const calls = new Map<string, string>();
  const toolTimes: { durationMs?: number; timestamp: number }[] = [];
  let active = !!owner;
  for (const e of page.items) {
    if (ContentPublicationEntry.is(e) && e.data.delivery?.inputEntryId === input.id &&
        e.data.source?.conversationId === input.conversationId &&
        e.data.parts.some(p => "assetId" in p && p.asset?.id === p.assetId && p.asset.kind === p.type)) {
      a.publications.push(publication(e, "attachment"));
      if (a.status !== "published") a.status = "partial";
    }
    if (owner && RunFailureEntry.is(e) && e.data.sourceMessageId === first &&
        (!e.data.recovery || e.data.recovery.owner === owner.id) &&
        ((owner.status === "unanswered" && owner.reason === e.data.reason) ||
          (owner.status === "done" && e.data.reason === "no_publication" && owner.answer && owner.answer < e.id))) {
      a.reason = e.data.reason;
      a.stage = e.data.failureStage;
      a.signal = failureSignal(e.data.signal);
      a.timeout = e.data.timeout;
      a.finishedAt = e.data.at;
      a.version = e.data.version;
      active = false;
      continue;
    }
    if (!owner || !active) continue;
    if (D.UserEntry.is(e) || KuloUserEntry.is(e) || WorkspaceReceived.is(e)) {
      active = await sameRun(tx, e, owner);
      continue;
    }
    const msg = e.model?.[0];
    if (D.AssistantEntry.is(e) && msg?.role === "assistant") {
      if (asRecord(e.data)?.memberUpdate || asRecord(e.data)?.workspaceParallel) continue;
      for (const c of msg.content) if (c.type === "toolCall") calls.set(c.id, c.name);
      if (!msg.content.some(b => b.type === "toolCall") && msg.stopReason !== "error") active = false;
    }
    if (D.ToolResultEntry.is(e) && msg?.role === "toolResult" && calls.get(msg.toolCallId) === msg.toolName) {
      calls.delete(msg.toolCallId);
      recordTool(a, msg.toolName, msg.isError, msg.details);
      toolTimes.push({ timestamp: msg.timestamp, durationMs: msg.durationMs });
    }
  }
  const toolMs = !a.evidenceTruncated && !calls.size ? occupiedToolMs(toolTimes) : undefined;
  if (toolMs !== undefined) (a.timing ??= {}).toolMs = toolMs;
}

type Outcome = Awaited<ReturnType<typeof submissionLink>>["outcomes"][number];
async function linkedAttempt(tx: D.Tx, input: D.EntryRecord, outcome: Outcome, before: number) {
  const a = attempt(outcome.path, outcome.authorId ?? readWorkspaceAuthor(input.data)?.id);
  a.version = outcome.version;
  if (outcome.model) a.model = cloneDurable(outcome.model);
  a.finishedAt = outcome.at;
  if (outcome.startedAt) a.startedAt = outcome.startedAt;
  if (outcome.path === "acp") a.timing = compact({
    collectionMs: outcome.collectionMs,
    externalMs: outcome.answerSubmission ? hubInterval(outcome.startedAt, outcome.at) : undefined,
  });
  if (outcome.reason) {
    a.reason = outcome.reason;
    a.status = terminalReason(outcome.reason);
    a.stage = outcome.startedAt ? "external" : outcome.reason.startsWith("routing_") ? "routing" :
      outcome.path === "group" ? "publication" : "admission";
    return a;
  }
  let answer = outcome.publication;
  if (outcome.answerSubmission) {
    const s = await tx.submission(outcome.answerSubmission as D.SubmissionId);
    if (s?.conversationId !== input.conversationId || s.type !== "write") return a;
    if (s.status === "queued") a.status = "pending";
    if (s.status === "unanswered") { a.status = terminalReason(s.reason); a.reason = s.reason; }
    if (s.entry) answer = +s.entry;
  }
  if (answer && answer > input.id) await answerAt(tx, a, input.conversationId, answer, before);
  return a;
}

// Internal only. Callers must authorize the input AND every referenced
// publication in the same read transaction. No transcript strings escape.
export async function readConversationFact(tx: D.Tx, cid: number, inputEntryId: number, beforeEntryId = Number.MAX_SAFE_INTEGER): Promise<ConversationFact | undefined> {
  if (!Number.isSafeInteger(inputEntryId) || inputEntryId < 1 || inputEntryId >= beforeEntryId) return;
  const input = await tx.entry(inputEntryId as D.EntryId);
  if (!input || input.conversationId !== cid) return;
  if (KuloUserEntry.is(input) && typeof input.data.workspaceReceivedId === "number") {
    // Serial inbox delivery has a public receipt and a separate execution row.
    const id = input.data.workspaceReceivedId;
    if (!Number.isSafeInteger(id) || id < 1 || id >= input.id) return;
    const source = await tx.entry(id as D.EntryId);
    if (!source || source.conversationId !== cid || !WorkspaceReceived.is(source)
      || source.data.requestId !== input.data.requestId || source.data.text !== input.data.text
      || (source.data.projectScope ?? null) !== (input.data.projectScope ?? null)) return;
    return readConversationFact(tx, cid, id, beforeEntryId);
  }
  const attempts: ConversationAttempt[] = [];
  if (WorkspaceReceived.is(input) || (KuloUserEntry.is(input) &&
    (input.data.workspaceParallel || input.data.workspaceGroup || input.data.workspaceAuthor))) {
    const links = await groupLink(tx, cid, inputEntryId);
    for (const outcome of links.outcomes) {
      if (!outcome.publication || outcome.publication < beforeEntryId) attempts.push(await linkedAttempt(tx, input, outcome, beforeEntryId));
    }
    const st = await tx.doc(KuloStateDoc);
    for (const run of Object.values(st.workspaceRuns ?? {})) {
      if (run.groupCid !== cid || run.sourceEntryId !== inputEntryId || run.failed) continue;
      attempts.push({ ...attempt("group", run.memberId), status: run.stopped ? "stopped" : "running" });
    }
    const waiting = new Set<string | undefined>();
    for (const row of st.workspaceInbox?.[cid] ?? []) {
      if (row.entryId === inputEntryId) for (const member of row.selected.length ? row.selected : [undefined]) waiting.add(member);
    }
    const active = st.workspaceReplies?.[cid];
    if (active?.remaining.length && await publicGroupSource(tx, cid, active.sourceSubmissionId) === inputEntryId) {
      for (const member of active.remaining) waiting.add(member);
    }
    for (const id of waiting) attempts.push({ ...attempt("group", id), status: "pending" });
    const latest = [...new Map(attempts.map(a => [a.authorId, a.status])).values()];
    if (attempts.length || input.kind === WorkspaceReceived.kind || input.data.workspaceParallel) return {
      ...(links.routing && { routing: inferenceReceipt(links.routing) }),
      attempts, status: latest.every(s => s === latest[0]) ? latest[0] ?? "unknown"
      : latest.some(s => s === "published" || s === "partial") ? "partial" : "unknown" };
  }
  if (!KuloUserEntry.is(input) && !D.UserEntry.is(input)) return;
  const original = await inputSubmission(tx, input);
  if (!original) return;
  const author = readWorkspaceAuthor(input.data)?.id;
  const receivedAt = KuloUserEntry.is(input) && typeof input.data.createdAt === "number" ? input.data.createdAt : undefined;
  let collectionMs: number | undefined;
  let s: Sub | undefined = original;
  let first = +input.id;
  if (s.type === "write") {
    const link = await submissionLink(tx, cid, +s.id);
    collectionMs = link.collectionMs;
    first = link.firstEntry ?? first;
    const pending = (await tx.doc(PendingExternalInputs)).items[+s.id];
    for (const [i, outcome] of link.outcomes.entries()) {
      const a = await linkedAttempt(tx, input, outcome, beforeEntryId);
      const next = link.outcomes[i + 1]?.evidenceAfter ?? pending?.evidenceAfter;
      if (outcome.evidenceAfter) await scanEvidence(tx, input, a, Math.min(beforeEntryId, next ? next + 1 : beforeEntryId), outcome.evidenceAfter);
      attempts.push(a);
    }
    if (pending?.cid === cid) {
      const a = attempt("acp", author);
      a.status = pending.startedAt ? "running" : "pending";
      if (pending.startedAt) a.startedAt = pending.startedAt;
      if (pending.collectionMs !== undefined) a.timing = { collectionMs: pending.collectionMs };
      a.version = pending.version;
      attempts.push(a);
    }
    if ((await tx.doc(InputWindowDoc)).batch?.ids.includes(+s.id)) return { status: "pending", attempts };
    if (link.owner) s = await tx.submission(link.owner as D.SubmissionId);
    else {
      const legacy = await tx.submissionByRequest(input.conversationId, `kulo:joined:${cid}:${input.id}`);
      s = legacy?.type === "continue" ? legacy : undefined;
    }
  }
  const seen = new Set<number>();
  let after = +input.id;
  while (s && s.conversationId === cid && s.type !== "write" && seen.size < 32 && !seen.has(+s.id)) {
    seen.add(+s.id);
    const a = await builtinAttempt(tx, s, author, beforeEntryId, seen.size === 1 ? receivedAt : undefined, seen.size === 1 ? collectionMs : undefined);
    const link = s.status === "unanswered" || (s.status === "done" && !a.publications.length)
      ? await submissionLink(tx, cid, +s.id) : undefined;
    const boundary = link?.retryAfter;
    await scanEvidence(tx, input, a, Math.min(beforeEntryId, boundary ? boundary + 1 : beforeEntryId), after, s, first);
    attempts.push(a);
    if (!link?.next) break;
    if (boundary && boundary >= beforeEntryId) break;
    const next = link?.next;
    after = boundary ?? beforeEntryId;
    s = next ? await tx.submission(next as D.SubmissionId) : undefined;
  }
  return { status: attempts.at(-1)?.status ?? "unknown", attempts };
}
