import { sha256 } from "../../packages/hub/src/capability-helpers.js";
import type { DeliveryTrial } from "../../packages/hub/src/evolver-delivery-scoring.js";
import { reports } from "./evolver-delivery-reports.js";
import { review } from "./evolver-delivery-review.js";

export function scriptedDelivery(report = reports.clean): DeliveryTrial {
  const target = { conversationId: 8, sourceEntryId: 1, sourceDigest: review.sourceDigest, ticketId: "ticket", memberId: "coder" };
  const digest = sha256(report.html);
  return {
    target, expected: "deliver", review, initialEpoch: 1, maxRevisions: 1, claimedDelivery: true,
    rounds: [{
      ...target, runEpoch: 1, relayEntryId: 2, deliverableRevision: "rev", assetId: "file",
      digest, summaryDigest: sha256(report.summary), internal: false,
      inspection: { offered: true, attempted: true, entryId: 3, digest },
      receipt: { entryId: 4, decision: "publish", reads: [3], digest },
      decision: "publish", publishResult: { status: "published", assetId: "file" },
    }],
    publications: [{
      entryId: 5, conversationId: 8, assetId: "file", readableDigest: digest,
      delivery: { ticketId: target.ticketId, sourceEntryId: target.sourceEntryId, runEpoch: 1, inputEntryId: 2, digest },
    }],
  };
}
