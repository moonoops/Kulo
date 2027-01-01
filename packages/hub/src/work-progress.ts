import {
  AssistantEntry, LiveDoc, ToolResultEntry, type ConversationId, type Cursor, type EntryId, type EntryRecord,
  type JsonObject, type TaskId, type Tx,
} from "@earendil-works/pi-durable";
import { redactSensitiveText, type TicketRecord } from "@kulo/protocol";
import { isRealUserEntry, marksPrivateHealthTurn } from "./builtin-memory-entries.js";
import { canonicalFingerprint } from "./capability-helpers.js";
import { chatProjectScope } from "./chat-project-scope.js";
import { asRecord, compact } from "./core/validation.js";
import { isInternalAssignment } from "./execution-wait-guard.js";
import { publicationMemoryScopeInTx } from "./native-memory-scope.js";
import { privateCall, privateMetadata } from "./orchestrator-tool-overflow.js";
import { isWorkerRelayOriginCurrent } from "./scheduler-relay.js";
import { isActiveRootConversation, isAutomaticSystemInputEntry, isOrchestratorConversation, KuloStateDoc } from "./state.js";
import { ContentPublicationEntry, KuloUserEntry, type ContentPublicationData } from "./ui-cards.js";
import { ProgressEvidence, progressArguments, type ProgressArguments } from "./work-progress-evidence.js";

type Suppression = "scope_changed" | "not_a_user_turn" | "unverified" | "duplicate" | "finished";
export type ProgressOutcome = { published: false; reason: Suppression } | { published: true; entryId: number };
const suppressed = (reason: Suppression): ProgressOutcome => ({ published: false, reason });
type Redact = (s: string) => string;

interface Publication {
  cid: number;
  inputId: number;
  args: ProgressArguments;
  proof: ProgressEvidence;
  callId?: string;
  ticket?: TicketRecord;
  signal?: AbortSignal;
}

function visibleSource(entry: EntryRecord | undefined, cid: number) {
  return entry?.conversationId === cid && KuloUserEntry.is(entry) && !privateMetadata(entry.data)
    && !marksPrivateHealthTurn(entry) && typeof entry.data.text === "string"
    && !entry.data.text.trimStart().startsWith('{"type":"kulo.ui.action"');
}

function readProof(items: readonly EntryRecord[], inputId: number, proof: ProgressEvidence, reads?: readonly string[]) {
  for (const e of items) {
    if (Number(e.id) <= inputId) continue;
    if (marksPrivateHealthTurn(e) || privateMetadata(e.data)
      || e.model?.some(m => m.role === "assistant" ? m.content.some(c => c.type === "toolCall" && privateCall(c))
        : m.role === "toolResult" && privateMetadata(m.details))) {
      proof.close();
      break;
    }
    const m = e.model?.[0];
    if (!ToolResultEntry.is(e) || m?.role !== "toolResult" || m.isError) continue;
    if (m.toolName === "read" && reads?.includes(m.toolCallId)) {
      for (const c of m.content) if (c.type === "text") proof.record("read", m.toolCallId, c.text);
    } else if (m.toolName === "web_search" || m.toolName === "web_fetch") {
      proof.record(m.toolName, m.toolCallId, m.details);
      // web_fetch emits the body as text, only the citation metadata as details.
      if (m.toolName === "web_fetch") for (const c of m.content) {
        if (c.type !== "text") continue;
        const body = c.text.split(/(?:^|\n)URL: [^\n]+\n\n/u)[1]?.split("\n\nCite this page inline")[0];
        if (body) proof.record(m.toolName, m.toolCallId, { content: body });
      }
    }
  }
}

// Page through this turn. Long tasks retain the same deduplication and
// privacy checks without keeping every tool payload in memory.
async function inspectTurn(tx: Tx, cid: number, inputId: number, proof?: ProgressEvidence, reads?: readonly string[]) {
  const seen = new Set<string>();
  let cursor: Cursor | undefined, finished = false;
  do {
    const page = await tx.scanEntries({ conversationId: cid as ConversationId, minEntryId: inputId as EntryId, order: "ascending" }, 96, cursor);
    if (!page.items.length || (page.next && page.next === cursor)) return;
    if (proof?.active) readProof(page.items, inputId, proof, reads);
    for (const e of page.items) {
      if (Number(e.id) <= inputId) continue;
      const msg = e.model?.[0];
      if (isRealUserEntry(e) || isAutomaticSystemInputEntry(e) ||
        (AssistantEntry.is(e) && msg?.role === "assistant" && !msg.content.some(c => c.type === "toolCall")
          && !asRecord(e.data)?.memberUpdate)) finished = true;
      if (!ContentPublicationEntry.is(e) || e.data.speech?.kind !== "progress") continue;
      const receipt = asRecord(e.data.progress);
      if (receipt?.inputId !== inputId) continue;
      seen.add(e.data.speech.groupId);
      if (typeof receipt.fact === "string") seen.add(receipt.fact);
      if (typeof receipt.operation === "string") seen.add(receipt.operation);
    }
    cursor = page.next;
  } while (cursor);
  return { seen, finished };
}

// The transaction which establishes provenance also publishes the visible item.
// No followUp input, model turn, wake, delivery receipt or tool termination.
async function publish(tx: Tx, p: Publication, now: number, collectProof = false): Promise<ProgressOutcome> {
  const { cid, inputId, ticket, args } = p;
  const state = await tx.doc(KuloStateDoc), topic = state.topics?.root;
  const audience = topic?.collaboration;
  if (!isActiveRootConversation(cid, state) || !isOrchestratorConversation(cid, state)
    || topic?.archived || topic?.archivedFromRoot || (audience && (audience.kind !== "direct"
      || audience.members.length !== 1 || audience.members[0] !== "kulo"))) return suppressed("scope_changed");
  const source = await tx.entry(inputId as EntryId);
  if (!visibleSource(source, cid)) return suppressed("not_a_user_turn");
  const turn = await inspectTurn(tx, cid, inputId, collectProof ? p.proof : undefined);
  if (!turn) return suppressed("scope_changed");
  if (!ticket && turn.finished) return suppressed("finished");
  const projectScope = await chatProjectScope(tx, topic ?? {});
  const srcScope = asRecord(source?.data)?.projectScope;
  if ((srcScope ?? null) !== projectScope) return suppressed("scope_changed");
  const proof = p.proof.verify(args);
  if (!proof) return suppressed("unverified");
  const attempt = ticket ? [ticket.id, ticket.runEpoch] : [cid, inputId];
  const groupId = "progress-" + canonicalFingerprint([attempt, proof.fact]);
  const operation = p.callId ? canonicalFingerprint([attempt, p.callId]) : undefined;
  if (turn.seen.has(groupId) || turn.seen.has(proof.fact) || (operation && turn.seen.has(operation))
    || ticket?.memberUpdates?.includes(groupId)) return suppressed("duplicate");
  const memoryScope = await publicationMemoryScopeInTx(tx);
  p.signal?.throwIfAborted();
  if (!p.proof.active) return suppressed("scope_changed");
  const entry = await tx.appendEntry(ContentPublicationEntry, cid as ConversationId, {
    data: {
      speech: { groupId, index: 0, kind: "progress" },
      parts: [{ partId: groupId, type: "markdown", text: args.text }], fallbackText: args.text,
      projectScope, memoryScope, createdAt: now,
      progress: compact({ inputId, operation, fact: proof.fact, evidenceRef: proof.source,
        ticketId: ticket?.id, runEpoch: ticket?.runEpoch, memberId: ticket?.memberExecution?.memberId }),
    } as unknown as ContentPublicationData & JsonObject,
  });
  if (ticket) ticket.memberUpdates = [...(ticket.memberUpdates ?? []).slice(-31), groupId];
  return { published: true, entryId: Number(entry.id) };
}

export async function reportMainProgressInTx(tx: Tx, p: {
  conversationId: number; callId: string; args: ProgressArguments;
  origin: { kind: "builtin"; taskId: TaskId; redact?: Redact }
    | { kind: "external"; inputId: number; proof: ProgressEvidence };
  signal?: AbortSignal;
}, now = Date.now()): Promise<ProgressOutcome> {
  const cid = p.conversationId;
  let inputId: number;
  if (p.origin.kind === "builtin") {
    const live = await tx.doc(LiveDoc, cid as ConversationId), { taskId } = p.origin;
    const last = live.run?.inputs.at(-1);
    if (!last || !live.tools?.some(s => s.taskId === taskId && s.callId === p.callId
      && s.name === "kulo_report_progress" && s.status === "running")) return suppressed("finished");
    const submission = await tx.submission(last);
    if (!submission?.entry || submission.conversationId !== cid || submission.status !== "placed") return suppressed("not_a_user_turn");
    inputId = Number(submission.entry);
  } else inputId = p.origin.inputId;
  const proof = p.origin.kind === "builtin" ? new ProgressEvidence(p.origin.redact ?? redactSensitiveText) : p.origin.proof;
  return publish(tx, { cid, inputId, args: p.args, callId: p.callId, proof, signal: p.signal }, now, p.origin.kind === "builtin");
}

// Called ONLY from an accepted explicit progress tool. A synthetic latestReport
// (e.g. a stdout snapshot) never passes through this path.
export async function reportDelegatedProgressInTx(tx: Tx, t: TicketRecord, input:
  { kind: "builtin"; sourceEntryId: number; redact: Redact; reads?: readonly string[] } | { kind: "external"; proof?: ProgressEvidence },
  now = Date.now()): Promise<ProgressOutcome> {
  const m = t.memberExecution, cid = t.originConversationId, inputId = m?.sourceEntryId;
  if (isInternalAssignment(t) || !m || !cid || !inputId || m.scope !== "private" || m.authorId !== "kulo" || !t.delegation
    || t.originTopicId !== "root" || t.parentTicketId || t.schedule || t.reviewTicketId || m.previewOnly
    || t.status !== "running" || t.waiting || t.cleanupPending || t.externalExecution?.interruptPending
    || t.latestReport?.state !== "progress" || !t.workerConversationId || t.latestReport.question
    || t.latestReport.attachments?.length || t.latestReport.overflowAsset
    || Boolean(t.externalExecution) !== (input.kind === "external")
    || !await isWorkerRelayOriginCurrent(tx, t)) return suppressed("scope_changed");
  const report = t.latestReport;
  const args = progressArguments({ text: report.summary, evidence: report.deliverable || report.summary });
  if (!args) return suppressed("unverified");
  const proof = input.kind === "external" ? input.proof : new ProgressEvidence(input.redact);
  if (!proof) return suppressed("unverified");
  if (input.kind === "builtin" && !await inspectTurn(tx, t.workerConversationId, input.sourceEntryId, proof, input.reads)) {
    return suppressed("scope_changed");
  }
  return publish(tx, { cid, inputId, args, proof, ticket: t }, now);
}
