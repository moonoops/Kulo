import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ConversationId, Tx } from "@earendil-works/pi-durable";
import type { TicketRecord } from "@kulo/protocol";
import { submissionLink } from "./conversation-links.js";
import { compact } from "./core/validation.js";
import type { GenerationProof } from "./delivery-observation.js";
import { transportFacts } from "./delivery-transport.js";

// The worker's actual admission, shared with the restart gate. It stays
// addressable across retries and replacement of the ticket's latest report.
export const memberRequestId = (t: Pick<TicketRecord, "id" | "runEpoch">) => `kulo:worker-run:${t.id}:${t.runEpoch}`;
export type MemberTrace = { input: number; calls: GenerationProof[]; truncated?: boolean };
type Pending = {
  task: number; admission: number; finish?: (answer: AssistantMessage) => GenerationProof;
};
export type MemberRequests = WeakMap<AbortSignal, Pending>;

// Only summarize completed calls actually observed at the adapter. A
// missing receipt, an interrupted request or a zero placeholder cannot
// supply a price. This is not an account-level or run-level cost ledger.
export async function memberEvidence(tx: Tx, worker: number, ticket: string, epoch: number, before: number) {
  const sub = await tx.submissionByRequest(worker as ConversationId, memberRequestId({ id: ticket, runEpoch: epoch }));
  if (sub?.type !== "input" || sub.conversationId !== worker || !sub.entry || sub.entry >= before) return;
  const trace = (await submissionLink(tx, worker, +sub.id)).member;
  if (!trace || trace.input !== +sub.entry || !trace.calls.length) return;
  const { calls } = trace;
  const total = (field: "tokens" | "estimatedUSD") => {
    let sum = 0;
    for (const c of calls) {
      const value = c[field];
      if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return;
      sum += value;
    }
    if (Number.isFinite(sum)) return sum;
  };
  return compact({ reportedCalls: calls.length, truncated: trace.truncated === true || undefined,
    tokens: total("tokens"), estimatedUSD: total("estimatedUSD"), transport: transportFacts(calls) });
}

export function memberResponse(requests: MemberRequests, signal: AbortSignal, task: number, answer: AssistantMessage) {
  const pending = requests.get(signal);
  requests.delete(signal);
  if (!pending?.finish || pending.task !== task || signal.aborted || answer.stopReason === "deferred") return;
  const call = pending.finish(answer);
  return async (tx: Tx, worker: ConversationId, request: string) => {
    const sub = await tx.submissionByRequest(worker, request);
    if (sub?.id !== pending.admission || sub.status !== "placed" || sub.conversationId !== worker || !sub.entry) return;
    const link = await submissionLink(tx, +worker, +sub.id);
    const trace: MemberTrace = link.member ?? { input: +sub.entry, calls: [] };
    if (trace.input !== +sub.entry || trace.calls.some(c => c.task === call.task)) return;
    if (trace.calls.length >= 24) trace.truncated = true;
    else trace.calls.push(call);
    link.member = trace;
  };
}
