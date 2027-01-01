import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import * as D from "@earendil-works/pi-durable";
import { KULO_VERSION } from "@kulo/protocol";
import { chatRoutingData } from "./chat-submissions.js";
import { appendInterruptions } from "./conversation-interruptions.js";
import type { MainBrainRecovery } from "./main-brain-recovery.js";
import { KuloHttpError } from "./core/errors.js";
import { asRecord, compact } from "./core/validation.js";
import { combineObservation, type GenerationClock, type ModelObservation } from "./runtime-observation.js";
import type { MainBrainTurnContextInput, RecallObservation } from "./recall-observation.js";

// No text, model output, device identifiers, or raw errors here. Submissions own
// input and continue outcomes. Only a passive write needs another owner.
type Outcome = {
  collectionMs?: number;
  model?: ModelObservation;
  at: number; version: string; authorId?: string; startedAt?: number;
  answerSubmission?: number; publication?: number; reason?: string; path: "builtin" | "acp" | "group"; evidenceAfter?: number;
};
type Link = { owner?: number; firstEntry?: number; next?: number; retryAfter?: number; model?: ModelObservation;
  routing?: import("./background-observation.js").InferenceReceipt;
  review?: import("./delivery-observation.js").ReviewTrace;
  member?: import("./member-observation.js").MemberTrace;
  clock?: GenerationClock; collectionMs?: number; outcomes: Outcome[] };
const Links = D.defineDocFamily<Link & D.JsonObject, null>({
  kind: "kulo.conversation-links", version: 1, family: true, scope: "conversation", history: "latest", fork: "initial",
  initial: () => ({ outcomes: [] }), checkpointWhen: () => true,
});
export const submissionLink = (tx: D.Tx, cid: number, id: number) =>
  tx.doc(Links, cid as D.ConversationId, "s" + id, null);
export const groupLink = (tx: D.Tx, cid: number, id: number) =>
  tx.doc(Links, cid as D.ConversationId, "g" + id, null);

export async function recordGeneration(tx: D.Tx, cid: number, ids: number[], observation: ModelObservation, clock?: GenerationClock) {
  for (const id of ids) {
    const link = await submissionLink(tx, cid, id);
    link.model = combineObservation(link.model, observation);
    if (clock) link.clock = { ...clock, contextMs: (link.clock?.contextMs ?? 0) + clock.contextMs };
    else delete link.clock;
  }
}

export async function groupOutcome(
  tx: D.Tx, cid: number, input: number, authorId: string | undefined, publication?: number, reason?: string,
  external?: Pick<Outcome, "startedAt" | "version">,
) {
  const link = await groupLink(tx, cid, input);
  link.outcomes.push(compact({ at: Date.now(), path: "group" as const, version: external?.version ?? KULO_VERSION,
    startedAt: external?.startedAt, authorId, publication, reason }));
}

/** The public receipt may be the input itself, or the row accepted by the inbox before assignment. */
export async function publicGroupSource(tx: D.Tx, cid: number, subId: number) {
  const sub = await tx.submission(subId as D.SubmissionId);
  if (!sub?.entry || sub.conversationId !== cid) return;
  const input = await tx.entry(sub.entry);
  const receipt = asRecord(input?.data)?.workspaceReceivedId;
  return typeof receipt === "number" ? receipt : +sub.entry;
}

export async function closeGroupQueue(tx: D.Tx, cid: number, subId: number, members: readonly string[], reason: string) {
  if (!members.length) return;
  const source = await publicGroupSource(tx, cid, subId);
  if (source) for (const member of members) await groupOutcome(tx, cid, source, member, undefined, reason);
}

// For programmatic sends without an id use an opaque, local submission key.
// Never expose this key to clients as a request id or put it into model input.
export function submissionRequest(data: D.JsonObject, requestId?: string) {
  if (requestId) return { requestId };
  const ref = "kulo:local-input:" + randomUUID();
  data.admissionRef = ref;
  return { requestId: ref };
}

export async function inputSubmission(tx: D.Tx, e: D.EntryRecord): Promise<D.SubmissionRecord | undefined> {
  const ref = asRecord(e.data)?.admissionRef ?? chatRoutingData(e).requestId;
  if (typeof ref !== "string") return;
  const s = await tx.submissionByRequest(e.conversationId, ref);
  return s?.entry === e.id && s.conversationId === e.conversationId ? s : undefined;
}

export async function receiveInputs(tx: D.Tx, cid: number, ids: readonly number[], owner: number, firstEntry: number, waits?: readonly (number | undefined)[]) {
  for (const [i, id] of ids.entries()) Object.assign(await submissionLink(tx, cid, id), compact({ owner, firstEntry, collectionMs: waits?.[i] }));
}

export async function retryInputs(tx: D.Tx, conv: D.Conversation, requestId?: string) {
  const cid = conv.id, ids = [...((await tx.doc(D.LiveDoc, cid)).runFailure?.inputs ?? [])];
  const last = ids.length && (await tx.scanEntries({ conversationId: cid, order: "descending" }, 1)).items[0];
  const next = await conv.admit(tx, compact({ type: "continue" as const, requestId }));
  for (const id of ids) if (id !== next) {
    const link = await submissionLink(tx, cid, id);
    if (last) link.retryAfter = +last.id;
    link.next = next;
  }
  return next;
}

export async function rejectInputs(tx: D.Tx, batch: { cid: number; external: boolean; ids: readonly number[] }, reason: string, notice = false) {
  for (const id of batch.ids) {
    const link = await submissionLink(tx, batch.cid, id);
    link.outcomes.push({ at: Date.now(), version: KULO_VERSION, path: batch.external ? "acp" : "builtin", reason });
  }
  if (notice) await appendInterruptions(tx, batch.ids.map(id => ({ id, cid: batch.cid, reason, version: KULO_VERSION })),
    batch.external ? "acp" : "builtin");
}

// The native runner queue is process-local. Reserve ownership in the commit
// admitting the write. Only outstanding items are visited on startup. Never
// redispatch: an unobserved remote operation might already have taken effect.
// Queue items, including steers, carry their private reservation. A repeated
// attempt for the same input and another group speaker have distinct owners.
export type ExternalHandoff = { id: number; attempt: string };
type Pending = { cid: number; startedAt?: number; attempt: string; version: string; evidenceAfter?: number; collectionMs?: number };
export const PendingExternalInputs = D.defineDoc<{ items: Record<string, Pending> } & D.JsonObject>({
  kind: "kulo.pending-external-inputs", version: 1, scope: "session",
  initial: () => ({ items: {} }), checkpointWhen: () => true,
});
const closed = () => new Error("本轮回复已结束，无法再次发表。");
export async function reserveExternal(tx: D.Tx, cid: number, ids: readonly number[], waits?: readonly (number | undefined)[]): Promise<ExternalHandoff[]> {
  const pending = await tx.doc(PendingExternalInputs), attempt = randomUUID();
  return ids.map((id, index) => {
    if (pending.items[id]) throw closed();
    pending.items[id] = compact({ cid, attempt, version: KULO_VERSION, collectionMs: waits?.[index] });
    return { id, attempt };
  });
}

export async function reserveExternalRetry(h: D.Harness, e: D.EntryRecord, onAdmit?: (tx: D.Tx) => Promise<void>) {
  return h.commit(async tx => {
    const original = await inputSubmission(tx, e);
    if (original?.type === "write") {
      const prior = (await submissionLink(tx, +e.conversationId, +original.id)).outcomes.at(-1);
      if (prior?.reason === "external_result_unknown") {
        throw new KuloHttpError(409, "retry_effects_uncertain", "外部执行结果尚未确认。请先核对原操作，避免重复执行。");
      }
      if (prior?.answerSubmission) {
        const answer = await tx.submission(prior.answerSubmission as D.SubmissionId);
        if (answer?.conversationId === e.conversationId && answer.type === "write" && answer.status !== "unanswered") return false;
      }
    }
    await onAdmit?.(tx);
    if (original?.type !== "write") return;
    return reserveExternal(tx, e.conversationId, [+original.id]);
  }, BG);
}

async function settle(tx: D.Tx, id: number, p: Pending, reason?: string, answerSubmission?: number, authorId?: string, model?: ModelObservation) {
  const link = await submissionLink(tx, p.cid, id);
  link.outcomes.push(compact({ path: "acp" as const, version: p.version, at: Date.now(), startedAt: p.startedAt,
    evidenceAfter: p.evidenceAfter, collectionMs: p.collectionMs, authorId, reason, answerSubmission, model }));
  delete (await tx.doc(PendingExternalInputs)).items[id];
}

export async function recoverExternalInputs(h: D.Harness) {
  const open = await h.snapshot(PendingExternalInputs, BG);
  if (!open || !Object.keys(open.items).length) return;
  await h.commit(async tx => {
    const pending = await tx.doc(PendingExternalInputs);
    const notices = [];
    for (const [id, p] of Object.entries(open.items)) {
      if (pending.items[id]?.attempt !== p.attempt) continue;
      const s = await tx.submission(+id as D.SubmissionId);
      if (s?.conversationId !== p.cid || !await tx.conversation(s.conversationId)) delete pending.items[id];
      else {
        const reason = p.startedAt ? "external_result_unknown" : "handoff_interrupted";
        await settle(tx, +id, p, reason);
        notices.push({ ...p, id: +id, reason });
      }
    }
    await appendInterruptions(tx, notices, "acp");
  }, BG);
}

export type ExternalRecall = ExternalHandoff & { result: RecallObservation };
type Holder = { conversationId: number; handoffs?: ExternalHandoff[]; workspaceAuthor?: { id: string }; cancelled?: boolean;
  modelObservation?: ModelObservation; recall?: ExternalRecall; recovery?: MainBrainRecovery };

export function externalRecallInput(a: Holder & { topicId: string; inputEntryIds: number[] }): MainBrainTurnContextInput {
  const input: MainBrainTurnContextInput = { conversationId: a.conversationId, topicId: a.topicId, inputEntryIds: [...a.inputEntryIds] };
  // New steers can join while context is being built. Bind the receipt to
  // the original reservation, and omit it for ambiguous coalesced inputs.
  if (a.topicId === "root" && input.inputEntryIds.length === 1 && a.handoffs?.length === 1) {
    const { id, attempt } = a.handoffs[0]!;
    input.observeRecall = result => { a.recall = { id, attempt, result }; };
  }
  return input;
}
async function owned(tx: D.Tx, a: Holder, strict: boolean) {
  if (!a.handoffs?.length) return [];
  const pending = await tx.doc(PendingExternalInputs);
  return a.handoffs.flatMap(({ id, attempt }) => {
    const p = pending.items[id];
    if (p?.cid === a.conversationId && p.attempt === attempt) {
      const model = a.modelObservation && a.recall?.id === id && a.recall.attempt === attempt
        ? { ...a.modelObservation, recall: a.recall.result } : a.modelObservation;
      return [{ id, p, model }];
    }
    if (strict) throw closed();
    return [];
  });
}
export async function beginExternal(h: D.Harness, a: Holder) {
  if (!a.handoffs?.length) return;
  await h.commit(async tx => {
    const latest = await tx.latestEntryId(a.conversationId as D.ConversationId);
    for (const { p } of await owned(tx, a, true)) if (!p.startedAt) {
      if (latest) p.evidenceAfter = +latest;
      p.startedAt = Date.now();
    }
  }, BG);
}
export async function prepareExternalPublication(tx: D.Tx, a: Holder) {
  if (a.cancelled) throw closed();
  const records = await owned(tx, a, true);
  return async (answer: D.SubmissionId) => {
    if (a.cancelled) throw closed();
    for (const { id, p, model } of records) await settle(tx, id, p, undefined, +answer, a.workspaceAuthor?.id, model);
    return answer;
  };
}
export async function endExternal(h: D.Harness, a: Holder, reason: string) {
  if (!a.handoffs?.length) return;
  const attempt = a.handoffs[0]!.attempt;
  return h.commit(async tx => {
    const notices = [];
    for (const { id, p, model } of await owned(tx, a, false)) {
      const outcome = reason === "external_result_unknown" && !p.startedAt ? "handoff_interrupted" : reason;
      notices.push({ ...p, id, reason: outcome, recovery: p.startedAt && !a.cancelled ? a.recovery : undefined });
      await settle(tx, id, p, outcome, undefined, a.workspaceAuthor?.id, model);
    }
    const notes = await appendInterruptions(tx, notices, "acp");
    return notes.find(n => n.attempt === attempt)?.receipt;
  }, BG);
}
