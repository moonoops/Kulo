import { describe, expect, it } from "vitest";
import { MODEL_TIMEOUTS } from "@kulo/protocol";
import {
  BACKSTAGE_REVIEW_IN_FLIGHT_LEASE_MS, hasInFlightBackstageReview, type BackstageReviewTaskRecord,
} from "../packages/hub/src/backstage-review.js";

describe("Background inference budgets", () => {
  it("reserves the inference window only until a draft is persisted", () => {
    const task: BackstageReviewTaskRecord = {
      candidateKey: "reminder", fingerprint: "f", track: "requested", status: "in_flight",
      topicId: "root", conversationId: 1, retryable: true, attempts: 1, updatedAt: 1,
    };
    const doc = { reviewTasks: { reminder: task } };
    const afterRecoveryLease = task.updatedAt + BACKSTAGE_REVIEW_IN_FLIGHT_LEASE_MS;
    expect(hasInFlightBackstageReview(doc, "reminder", afterRecoveryLease)).toBe(true);
    expect(hasInFlightBackstageReview(doc, "reminder", afterRecoveryLease + MODEL_TIMEOUTS.totalMs)).toBe(false);
    expect(hasInFlightBackstageReview(doc, "reminder", task.updatedAt + 10, 10)).toBe(false);
    task.lastOutcome = "prepared";
    expect(hasInFlightBackstageReview(doc, "reminder", afterRecoveryLease)).toBe(false);
  });
});
