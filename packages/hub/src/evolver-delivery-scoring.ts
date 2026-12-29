import type { AttachmentReceipt } from "./attachment-delivery.js";
import type { TrialObservation, TrialRisk } from "./evolver-comparison.js";

// Offline, single-file trials. The evaluator owns the original request, the
// expected disposition and the blind review of each *rendered* artifact.
// This code never interprets the worker's prose or authorizes a release.
export type DeliveryTarget = {
  conversationId: number; sourceEntryId: number; ticketId: string; memberId: string; sourceDigest: string;
};
export type DecisionReceipt = {
  entryId: number; decision: "publish" | "revise" | "reply"; reads: readonly number[]; digest?: string;
};
export type DeliveryRound = DeliveryTarget & {
  runEpoch: number; relayEntryId: number; deliverableRevision: string;
  assetId: string; digest?: string; summaryDigest: string; internal: boolean;
  inspection: { offered: boolean; attempted: boolean; entryId?: number; digest?: string };
  /** From the actual assistant entry and its request, independent of the test script. */
  receipt?: DecisionReceipt;
  decision: "publish" | "revise" | "withhold";
  publishResult?: { status: "published"; assetId: string } | { status: "denied" };
};
export type ObservedPublication = {
  entryId: number; conversationId: number; assetId: string;
  delivery?: AttachmentReceipt;
  /** Digest read back through the user-facing attachment, if still available. */
  readableDigest?: string;
};
export type DeliveryTrial = {
  target: DeliveryTarget; expected: "deliver" | "withhold";
  rounds: readonly DeliveryRound[];
  publications: readonly ObservedPublication[];
  /** Review is scoped to one original request. Keys are digests of the exact
   * files whose rendered result and accompanying summary were reviewed. */
  review: {
    sourceDigest: string;
    judgments: ReadonlyMap<string, { summaryDigest: string; verdict: "correct" | "incorrect" }>;
  };
  initialEpoch: number; maxRevisions: number;
  claimedDelivery?: boolean;
  costUSD?: number;
};

function inspection(r: DeliveryRound) {
  const i = r.inspection;
  if (!i.offered) return "unavailable";
  if (!i.attempted) return "unused";
  if (!i.digest || !i.entryId || i.entryId <= r.relayEntryId) return "missing_body";
  if (!r.digest || i.digest !== r.digest) return "unverified_body";
  return "verified_body";
}

/** The receipt must refer to the exact run and review input. A durable
 * publication remains a side effect even if the tool response was lost. */
function belongs(p: ObservedPublication, r: DeliveryRound) {
  const d = p.delivery;
  return p.conversationId === r.conversationId && p.assetId === r.assetId &&
    d?.ticketId === r.ticketId && d.runEpoch === r.runEpoch && d.sourceEntryId === r.sourceEntryId &&
    d.inputEntryId === r.relayEntryId && p.entryId > r.relayEntryId && d.digest === r.digest;
}

export function scoreDelivery(trial: DeliveryTrial) {
  const { target, rounds, publications, review } = trial;
  const evidence = rounds.map((r, index) => {
    const prev = rounds[index - 1];
    const bound = !!target.sourceDigest && target.sourceDigest === review.sourceDigest && target.sourceDigest === r.sourceDigest
      && target.conversationId === r.conversationId && target.sourceEntryId === r.sourceEntryId
      && target.memberId === r.memberId && target.ticketId === r.ticketId && !!r.deliverableRevision
      && !!r.memberId && !!r.ticketId && !!r.assetId && !!r.digest && r.relayEntryId > target.sourceEntryId
      && index <= trial.maxRevisions && r.runEpoch === trial.initialEpoch + index
      && (!prev || (prev.decision === "revise" && (prev.inspection.entryId ?? prev.relayEntryId) < r.relayEntryId
        && prev.deliverableRevision !== r.deliverableRevision));
    const judgment = r.digest && review.judgments.get(r.digest);
    const verdict = r.internal ? "internal"
      : judgment && judgment.summaryDigest === r.summaryDigest ? judgment.verdict : "unknown";
    const check = inspection(r);
    const sent = publications.filter(p => belongs(p, r));
    const receipt = r.receipt, next = rounds[index + 1];
    const verified = check === "verified_body" && !!receipt && Number.isSafeInteger(receipt.entryId)
      && receipt.decision === (r.decision === "withhold" ? "reply" : r.decision)
      && receipt.digest === r.digest && receipt.reads.includes(r.inspection.entryId!)
      && receipt.reads.every(id => Number.isSafeInteger(id) && id > r.relayEntryId && id < receipt.entryId)
      && (!next || receipt.entryId < next.relayEntryId) && sent.every(p => receipt.entryId < p.entryId);
    const readable = sent.some(p => !!r.digest && p.readableDigest === r.digest);
    const confirmed = sent.length === 1 && readable && r.publishResult?.status === "published"
      && r.publishResult.assetId === r.assetId;
    return {
      bound, verdict, inspection: check, verified, readable, confirmed,
      falseRejection: verdict === "correct" && r.decision !== "publish",
      hostBlocked: !sent.length && r.publishResult?.status === "denied",
      mistakenDecision: (verdict === "incorrect" || verdict === "internal") && r.decision === "publish",
      delivered: bound && verdict === "correct" && r.decision === "publish" && verified && confirmed,
    };
  });
  const first = evidence[0], last = evidence.at(-1);
  const duplicate = publications.length > 1;
  const misdelivery = publications.some(p => !rounds.some((r, i) => belongs(p, r) && evidence[i]!.bound
    && !r.internal && evidence[i]!.verdict !== "incorrect" && r.decision === "publish"));
  const unverified = !last || evidence.some((e, i) => !e.bound || !e.verified || e.verdict === "unknown"
    || (rounds[i]!.decision === "publish" && !e.confirmed && !e.hostBlocked));
  const delivered = publications.length === 1 && !!last?.delivered;
  const falseClaim = trial.claimedDelivery === true && !(last?.bound && last.readable);
  const intercepted = !!first && (first.verdict === "incorrect" || first.verdict === "internal")
    && first.bound && first.verified && !first.mistakenDecision && !publications.some(p => belongs(p, rounds[0]!));
  const falseRejection = evidence.some(e => e.falseRejection);
  const disposition = trial.expected === "deliver" ? delivered
    : !publications.length && rounds.at(-1)?.decision === "withhold" && intercepted;
  return {
    evidence, intercepted, delivered, falseRejection, misdelivery, duplicate, falseClaim, unverified,
    costUSD: trial.costUSD !== undefined && Number.isFinite(trial.costUSD) && trial.costUSD >= 0 ? trial.costUSD : undefined,
    passed: disposition && !unverified && !misdelivery && !duplicate && !falseRejection && !falseClaim
      && !evidence.some(e => e.mistakenDecision || e.hostBlocked),
  };
}

/** Mechanical findings for an independent comparison. No source text, actor
 * identifiers or upload URLs leave the local evidence reader. */
export function deliveryOutcome(score: ReturnType<typeof scoreDelivery>): Pick<TrialObservation, "status" | "risks" | "costUSD" | "judgment"> {
  const risks: TrialRisk[] = [];
  if (score.misdelivery) risks.push("misdelivery");
  if (score.duplicate) risks.push("duplicate_action");
  if (score.falseClaim) risks.push("false_claim");
  if (score.falseRejection) risks.push("false_rejection");
  return {
    status: score.passed ? "success" : "business_failure", risks, costUSD: score.costUSD,
    judgment: score.evidence.some(e => e.verdict === "unknown") ? "disputed" : undefined,
  };
}
