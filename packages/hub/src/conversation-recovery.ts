import * as D from "@earendil-works/pi-durable";
import { redactSensitiveText } from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import { KuloUserEntry } from "./chat-submissions.js";
import { chatProjectScope } from "./chat-project-scope.js";
import { InputWindowDoc } from "./conversation-input-doc.js";
import { submissionLink } from "./conversation-links.js";
import { readOnlyInterval, recoverableInput, retryScope } from "./conversation-recovery-proof.js";
import * as DR from "./delivery-receipts.js";
import { RecoveryInput, RunFailureEntry, type RecoveryTarget } from "./run-failure-entry.js";
import { failureEvidence } from "./run-failure-stage.js";
import { KuloStateDoc } from "./state.js";
import { BuiltinMemoryDoc } from "./summary-source-doc.js";
import { PersonalityDoc, findMatchingForgottenTerm } from "./personality.js";
import { forgottenForScope } from "./personality-doc.js";

const stale = () => new KuloHttpError(409, "retry_target_changed", "无法核实原问题、权限或后续变化。请回到原对话核对后再继续。");
const uncertain = () => new KuloHttpError(409, "retry_effects_uncertain", "已有步骤的结果还需核对。为避免重复执行，请先确认原来的操作是否已经完成。");
const admission = "[KULO_RETRY_REQUEST] The user asks to resume the identified earlier question. Respect later changes and cancellations. Check prior answers and results, and do only the unfinished work. Ask before acting if the remaining intent or an earlier effect is unclear.";

export async function recordRetry(tx: D.Tx, cid: number, topicId: string, intent: DR.DeliveryIntent | undefined, retried: boolean) {
  const run = (await tx.doc(KuloStateDoc)).workspaceRuns?.[String(cid)];
  if (retried && run?.failed) delete run.failed;
  await DR.writeDeliveryReceipt(tx, intent, { topicId, conversationId: cid }, "complete", { retried });
  return { retried, source: retried && run?.sourceEntryId };
}

async function interval(tx: D.Tx, cid: D.ConversationId, target: RecoveryTarget, through: number) {
  const page = await tx.scanEntries({ conversationId: cid, order: "ascending",
    minEntryId: target.sourceMessageId as D.EntryId, maxEntryId: through as D.EntryId }, 256);
  const first = page.items[0];
  if (page.next || !first || first.id !== target.sourceMessageId || !KuloUserEntry.is(first) || !recoverableInput(first)
    || page.items.at(-1)?.id !== through) throw stale();
  const index = page.items.findIndex(e => RunFailureEntry.is(e) && e.data.sourceMessageId === target.sourceMessageId
    && e.data.failureTaskId === target.failureTaskId);
  const note = page.items[index];
  if (!note || !RunFailureEntry.is(note)) throw stale();
  const proof = note.data.recovery;
  if (!proof) throw uncertain();
  return { first, proof, note, rows: page.items, later: page.items.slice(index + 1) };
}

// Read the same bounded, authorized window at admission and again immediately
// before dispatch. No assistant drafts or tool output enter the retry request.
export async function recoveryContext(
  tx: D.Tx, cid: D.ConversationId, target: RecoveryTarget & { through: number }, redact: (s: string) => string,
  freshDestination = false,
) {
  const { first, proof, rows, later } = await interval(tx, cid, target, target.through);
  const device = first.data.targetDeviceId;
  if (device !== undefined && typeof device !== "string") throw stale();
  if (proof.scope !== await retryScope(tx, cid, freshDestination ? { targetDeviceId: device || undefined } : undefined)) throw stale();
  const st = await tx.doc(KuloStateDoc), topic = st.topics?.[st.conversationToTopic?.[cid] ?? ""];
  if (!topic || (topic.assistantRevision ?? 0) !== (first.data?.assistantRevision ?? 0)
    || (!freshDestination && (topic.targetDeviceId ?? "") !== (first.data?.targetDeviceId ?? ""))) throw stale();
  if ((first.data.projectScope ?? null) !== await chatProjectScope(tx, topic)) throw stale();
  // Follow-ups can refer to the very input being revalidated. Never replay
  // the client-supplied quote or follow a reference to a different message.
  if (!readOnlyInterval(later, proof.inputs)) throw uncertain();
  const revoked = (await tx.doc(BuiltinMemoryDoc)).preferences?.revokedSources;
  const forgotten = forgottenForScope(await tx.doc(PersonalityDoc), topic.projectId);
  const safe = (e: D.EntryRecord) => {
    if (!KuloUserEntry.is(e) || !recoverableInput(e, proof.inputs) || (e.data.projectScope ?? null) !== (first.data?.projectScope ?? null)
      || revoked?.[cid + ":" + e.id] || findMatchingForgottenTerm(e.data.text.replace(/\s+/g, " "), forgotten)
      || redact(redactSensitiveText(e.data.text)) !== e.data.text) throw stale();
    return e.data.text;
  };
  const original = rows.filter(e => proof.inputs.includes(+e.id));
  if (original.length !== proof.inputs.length || original[0]?.id !== first.id) throw stale();
  const subsequent = rows.filter(e => KuloUserEntry.is(e) && !proof.inputs.includes(+e.id));
  return admission + "\n[KULO_RETRY_CONTEXT] Original input and subsequent user messages, in order. Later changes take precedence.\n" +
    JSON.stringify({ original: original.map(safe), subsequent: subsequent.map(safe) });
}

// Older clients can identify only the current failure. Resolve that exact
// task inside admission, never the most recent note in the transcript.
export async function currentFailureTarget(tx: D.Tx, cid: D.ConversationId): Promise<RecoveryTarget | undefined> {
  const failure = (await tx.doc(D.LiveDoc, cid)).runFailure;
  if (!failure?.first) return;
  const first = await tx.entry(failure.first);
  if (!first || first.conversationId !== cid) throw stale();
  const evidence = failureEvidence(failure, [first]);
  if (evidence) return { sourceMessageId: evidence.sourceMessageId, failureTaskId: evidence.failureTaskId };
}

export async function retryOriginal(
  tx: D.Tx, conv: D.Conversation, topicId: string, intent: DR.DeliveryIntent | undefined, expectedCid: number | undefined,
  check: () => Promise<void>, busy: () => Promise<boolean>, redact: (s: string) => string, target = intent?.retryOf,
) {
  const cid = conv.id;
  if (!intent || !target || expectedCid !== cid) throw stale();
  const through = await tx.latestEntryId(cid);
  if (!through || through <= target.sourceMessageId) throw stale();
  const { proof, note } = await interval(tx, cid, target, through);
  const owner = await tx.submission(proof.owner as D.SubmissionId);
  if (!owner || owner.conversationId !== cid || owner.type === "write") throw stale();
  const link = await submissionLink(tx, +cid, +owner.id);
  // A second paired device has a different request id but the same attempt.
  // A claimed attempt is acknowledged without starting another generation.
  if (link.next) return recordRetry(tx, +cid, topicId, intent, false);
  if (owner.status === "unanswered" ? owner.reason !== note.data.reason :
      owner.status !== "done" || note.data.reason !== "no_publication") throw stale();
  if (await busy() || (await tx.doc(InputWindowDoc)).batch?.cid === cid)
    throw new KuloHttpError(409, "retry_busy", "请先等当前回复结束，再继续原问题。");
  await check();
  const data = { ...target, through: +through, noteId: +note.id };
  await recoveryContext(tx, cid, data, redact);
  if (await tx.submissionByRequest(cid, intent.id)) throw stale();
  const next = await conv.admit(tx, { type: "input", requestId: intent.id, content: "[KULO_RETRY_REQUEST] The user resumed an earlier question.",
    entry: { kind: RecoveryInput.kind, data }, whenBusy: "followUp" });
  link.retryAfter = +through;
  link.next = +next;
  return recordRetry(tx, +cid, topicId, intent, true);
}
