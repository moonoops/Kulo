import * as D from "@earendil-works/pi-durable";
import { canonicalFingerprint } from "./capability-helpers.js";
import { KuloUserEntry } from "./chat-submissions.js";
import { inputSubmission, submissionLink } from "./conversation-links.js";
import { asRecord } from "./core/validation.js";
import { contextAuthorityStampInTx } from "./native-memory-scope.js";
import { RecoveryInput, RunFailureEntry, type RecoveryProof } from "./run-failure-entry.js";
import { KuloSettingsDoc } from "./settings.js";
import { KuloStateDoc } from "./state.js";
import { classifyToolAction } from "./tool-surface.js";
import { memberGrantKey } from "./workspace-binding.js";

// A recovered backup can contain a genuine pre-takeover failure, but not
// the decisions and operations which happened on the other host afterwards.
const HostEpoch = D.defineDoc<{ value: number } & D.JsonObject>({
  kind: "kulo.recovery-host", version: 1, scope: "session", initial: () => ({ value: 0 }), checkpointWhen: () => true,
});
const StopEpoch = D.defineDoc<{ value: number } & D.JsonObject>({
  kind: "kulo.recovery-stop", version: 1, scope: "conversation", history: "latest", fork: "initial", initial: () => ({ value: 0 }), checkpointWhen: () => true,
});
export async function blockPastRecovery(tx: D.Tx, cid?: D.ConversationId) {
  const epoch = cid ? await tx.doc(StopEpoch, cid) : await tx.doc(HostEpoch);
  epoch.value++;
}

export async function retryScope(tx: D.Tx, cid: D.ConversationId, original?: { targetDeviceId?: string }) {
  const st = await tx.doc(KuloStateDoc), tid = st.conversationToTopic?.[cid];
  const topic = tid ? st.topics?.[tid] : undefined, agent = topic?.assistant;
  if (!topic || topic.conversationId !== cid || topic.deletedAt || topic.archived || !agent || agent.mainBrain
    || (topic.collaboration && topic.collaboration.kind !== "direct")) return;
  const authority = await contextAuthorityStampInTx(tx, +cid);
  if (authority.unverifiedReplica) return;
  const cfg = await tx.doc(KuloSettingsDoc);
  const recipient = memberGrantKey(agent, cfg.externalClients, cfg.model);
  if (!recipient) return;
  return canonicalFingerprint([authority, recipient, topic.assistantRevision ?? 0, original ? original.targetDeviceId : topic.targetDeviceId, topic.projectId,
    (await tx.doc(HostEpoch)).value, (await tx.doc(StopEpoch, cid)).value]);
}

export function recoverableInput(e: D.EntryRecord, originalInputs?: readonly number[]) {
  return KuloUserEntry.is(e) && typeof e.data.text === "string" && !!e.data.text.trim()
    && Array.isArray(e.data.attachments) && !e.data.attachments.length
    && (!e.data.replyTo || (e.data.replyTo.role === "user" && originalInputs?.includes(e.data.replyTo.messageId) === true))
    && !e.data.workspaceGroup && !e.data.workspaceReceivedId && !e.data.workspaceSourceEntryId && !e.data.workspaceParallel
    && !e.data.privateContext && !e.data.privateHealth && !e.data.excludeFromMemory && !e.data.relayRequestIds;
}

// Confirm an entire bounded interval, including every resolved call. Missing
// receipts, unclassified effects and nested tools cannot prove safe replay.
export function readOnlyInterval(rows: readonly D.EntryRecord[], originalInputs?: readonly number[]) {
  const pending = new Map<string, string>();
  for (const row of rows) {
    const data = asRecord(row.data);
    if (data?.privateContext || data?.privateHealth || data?.relayRequestIds || data?.excludeFromMemory) return false;
    if (D.SystemEntry.is(row) || recoverableInput(row, originalInputs)) continue;
    const msg = row.model?.[0];
    if (D.AssistantEntry.is(row) && msg?.role === "assistant") {
      for (const b of msg.content) {
        if (b.type !== "toolCall") continue;
        if (pending.has(b.id) || classifyToolAction({ name: b.name, args: b.arguments }).category !== "read") return false;
        pending.set(b.id, b.name);
      }
    } else if (D.ToolResultEntry.is(row) && msg?.role === "toolResult" &&
      !msg.nestedCalls?.calls.length && pending.get(msg.toolCallId) === msg.toolName) {
      pending.delete(msg.toolCallId);
    } else return false;
  }
  return !pending.size;
}

// Capture only references, after a final settlement and before publishing the
// failure note. A later command must still recheck the same authority.
export async function recoveryProof(
  tx: D.Tx, first: D.EntryRecord, last: D.EntryId, failed?: D.RunFailure,
): Promise<RecoveryProof | undefined> {
  const cid = first.conversationId;
  if (!recoverableInput(first) && !RecoveryInput.is(first)) return;
  const page = await tx.scanEntries({ conversationId: cid, minEntryId: first.id, maxEntryId: last, order: "ascending" }, 128);
  if (page.next || page.items.at(-1)?.id !== last || !readOnlyInterval(page.items.slice(1))) return;
  if (RecoveryInput.is(first)) {
    const note = await tx.entry(first.data.noteId as D.EntryId);
    if (!note || !RunFailureEntry.is(note) || note.conversationId !== cid ||
      note.data.failureTaskId !== first.data.failureTaskId || note.data.sourceMessageId !== first.data.sourceMessageId) return;
    const previous = note.data.recovery;
    if (!previous || previous.scope !== await retryScope(tx, cid) || page.items.slice(1).some(KuloUserEntry.is)) return;
    const next = (await submissionLink(tx, +cid, previous.owner)).next;
    const attempted = next && await tx.submission(next as D.SubmissionId);
    if (!attempted || attempted.entry !== first.id || attempted.conversationId !== cid ||
      (failed ? !failed.inputs.includes(attempted.id) : attempted.answer !== last)) return;
    return { owner: +attempted.id, inputs: [...previous.inputs], scope: previous.scope };
  }
  const inputs: number[] = [];
  let owner: number | undefined;
  for (const e of page.items.filter(KuloUserEntry.is)) {
    const s = await inputSubmission(tx, e);
    if (!s) return;
    const id = s.type === "write" ? (await submissionLink(tx, +cid, +s.id)).owner : +s.id;
    if (!id || (owner !== undefined && id !== owner)) return;
    owner = id;
    inputs.push(+e.id);
  }
  if (!owner || inputs[0] !== +first.id) return;
  const run = await tx.submission(owner as D.SubmissionId);
  if (run?.conversationId !== cid || (failed ? run.status !== "unanswered" || !failed.inputs.includes(run.id)
    : run.status !== "done" || run.answer !== last)) return;
  const scope = await retryScope(tx, cid);
  if (scope) return { owner, inputs, scope };
}
