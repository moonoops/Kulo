import type { Message } from "@earendil-works/pi-ai";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { canonicalFingerprint, sha256 } from "./capability-helpers.js";
import { KuloUserEntry } from "./chat-submissions.js";
import { deliveryRelay, reviewDecision, reviewRequest, reviewSource, type ReviewTrace } from "./delivery-observation.js";
import type { DecisionReceipt, DeliveryRound } from "./evolver-delivery-scoring.js";
import { fingerprint } from "./model-native-tools.js";
import { WorkerRelayEntry } from "./state.js";

/** Transient input supplied by an offline controller. Never put this material
 * in a trace, a comparison report or an observation sent to an agent. */
export type DecisionInput = {
  messages: Message[]; model: { provider: string; id: string }; effort?: string; maxTokens?: number;
};
type RoundIdentity = Pick<DeliveryRound, "conversationId" | "sourceEntryId" | "sourceDigest" | "ticketId" | "memberId" |
  "relayEntryId" | "assetId" | "digest" | "summaryDigest" | "internal" | "runEpoch" | "deliverableRevision">;
export type DecisionMaterial = {
  /** Only entries still in scope, in their original order. No fallback to live history or files. */
  entries: readonly EntryRecord[]; trace?: ReviewTrace; round: RoundIdentity;
  asset?: Uint8Array; requests: readonly DecisionInput[];
};

type Gap = "source" | "manifest" | "trace" | "decision" | "request" | "settings" | "tool_result" | "asset";
type Audit = { gap: Gap; receipt?: undefined } | { gap?: undefined; receipt: DecisionReceipt };

/** Verifies the input at one built-in decision. Neither a new trial permit
 * nor evidence of a provider's internal routing or a user's satisfaction. */
export function auditDecisionMaterial({ entries, trace, round: r, asset, requests }: DecisionMaterial): Audit {
  const here = entries.filter(e => +e.conversationId === r.conversationId);
  const original = here.find(e => +e.id === r.sourceEntryId);
  if (!original || !KuloUserEntry.is(original) || sha256(original.data.text) !== r.sourceDigest) return { gap: "source" };
  const entry = here.find(e => +e.id === r.relayEntryId);
  // Single-member, single-file evaluation. A combined summary is not a
  // separately judged summary for any of its members.
  if (!entry || !WorkerRelayEntry.is(entry) || entry.data.combinedMembers || entry.data.deliverableRevision !== r.deliverableRevision
      || sha256(entry.data.summary) !== r.summaryDigest) return { gap: "manifest" };
  const relay = deliveryRelay(entry);
  const index = relay?.files.findIndex(f => f.id === r.assetId && f.internal === r.internal && f.source === r.sourceEntryId &&
    f.ticketId === r.ticketId && f.epoch === r.runEpoch && f.member === r.memberId) ?? -1;
  if (!relay || index < 0) return { gap: "manifest" };
  if (trace?.relay !== +entry.id || trace.truncated || !trace.calls.length) return { gap: "trace" };
  const { call, choice, file, valid } = reviewDecision(relay, index, trace.calls, here, new Set(here.map(e => +e.id)));
  const response = choice?.model?.[0];
  if (!call || !choice || !file?.decision || file.decision === "conflict" || response?.role !== "assistant" ||
      trace.calls.find(c => c.files[index]?.decision) !== call) return { gap: "decision" };
  if (!valid || file.inspection !== "complete" || !file.entries?.length) return { gap: "tool_result" };
  // Select by the actual adapter request. A later acknowledgement, grading
  // note, or a different schema cannot replace the decision context.
  const request = requests.find(q => sha256(JSON.stringify(fingerprint(q))) === call.request);
  if (!request) return { gap: "request" };
  const source = reviewSource(entry, here.filter(e => e.id < choice.id), call.task);
  if (!source) return { gap: "trace" };
  const checked = reviewRequest(source, request.messages, request.model, request.effort, request.maxTokens,
    fingerprint(request))(response);
  if (checked.input !== call.input || checked.system !== call.system || checked.tools !== call.tools ||
      checked.offered !== call.offered || checked.maxTokens !== call.maxTokens ||
      canonicalFingerprint(checked.model) !== canonicalFingerprint(call.model)) return { gap: "settings" };
  // Re-bind both sides of each tool exchange using the pre-decision prefix.
  // A digest alone, a retained result's details, or a missing page is insufficient.
  if (canonicalFingerprint(checked.files[index]) !== canonicalFingerprint(file)) return { gap: "tool_result" };
  if (!asset?.length || sha256(asset) !== r.digest || file.digest !== r.digest) return { gap: "asset" };
  return { receipt: { entryId: +choice.id, decision: file.decision, reads: [...file.entries], digest: file.digest } };
}
