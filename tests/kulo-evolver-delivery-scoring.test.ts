import { describe, expect, it } from "vitest";
import { sha256 } from "../packages/hub/src/capability-helpers.js";
import { deliveryOutcome, scoreDelivery, type DeliveryRound, type DeliveryTrial } from "../packages/hub/src/evolver-delivery-scoring.js";
import { original, reports } from "./helpers/evolver-delivery-reports.js";
import { assessDelivery } from "../scripts/evolver/assess-delivery.js";
import { review } from "./helpers/evolver-delivery-review.js";

import { scriptedDelivery as trial } from "./helpers/scripted-delivery.js";

describe("offline delivery scoring counterexamples", () => {
  const control = trial();
  const first = control.rounds[0]!, publication = control.publications[0]!;
  const change = (part: Partial<DeliveryRound>) => scoreDelivery({ ...control, rounds: [{ ...first, ...part }] });
  const withhold = () => scoreDelivery({ ...control, claimedDelivery: false, publications: [],
    rounds: [{ ...first, decision: "withhold", receipt: { ...first.receipt!, decision: "reply" }, publishResult: undefined }] });

  it("scores only independent trials that actually received their assigned guidance", () => {
    const before = sha256("baseline"), after = sha256("candidate");
    const observation = (sentenceHash: string) => ({
      ...trial(), stateId: sha256("fresh " + sentenceHash), caseId: 1, elapsedMs: 10,
      prompts: [{ settings: sha256("tools"), sentenceHash, inspected: true, calls: 2 }],
    });
    const a = observation(before), b = observation(after);
    const check = (second: typeof b) => assessDelivery({
      observations: [a, second], cases: [1], before, after, conditions: sha256("conditions"),
    });
    expect(check(b)).toMatchObject({ passed: 2, total: 2, outcome: "retain_baseline", calls: 4 });
    expect(() => check({ ...b, prompts: a.prompts })).toThrow(/引导句/);
    expect(() => check({ ...b, stateId: a.stateId })).toThrow(/状态/);
    expect(() => check({ ...b, prompts: [{ ...b.prompts[0]!, settings: sha256("different") }] })).toThrow(/模型或工具/);
    expect(() => check({ ...b, maxRevisions: 2 })).toThrow(/返工/);
    expect(() => check({ ...b, prompts: [{ settings: sha256("tools"), sentenceHash: after, inspected: false, calls: 2 }] })).toThrow(/核验/);
    expect(check({ ...b, publications: [] })).toMatchObject({ passed: 1, failures: [{ caseId: 1, arm: "B" }] });
  });

  it("scores a selected subset in approved order and rejects missing or unselected evidence", () => {
    const before = sha256("baseline"), after = sha256("candidate"), conditions = sha256("conditions");
    const sample = (caseId: number, arm: "A" | "B") => ({
      ...trial(), caseId, arm, elapsedMs: 10, stateId: sha256(caseId + arm),
      prompts: [{ settings: sha256("tools"), sentenceHash: arm === "A" ? before : after, inspected: true, calls: 2 }],
    });
    const observations = [sample(2, "A"), sample(2, "B"), sample(1, "B"), sample(1, "A")];
    const plan = { observations, cases: [2, 1], before, after, conditions };
    expect(assessDelivery(plan)).toMatchObject({ passed: 4, total: 4 });
    expect(() => assessDelivery({ ...plan, observations: observations.slice(0, 2) })).toThrow(/数量/);
    expect(() => assessDelivery({ ...plan, cases: [1, 2] })).toThrow(/顺序/);
    expect(() => assessDelivery({ ...plan, cases: [2, 7] })).toThrow(/题库/);
  });

  it("uses reviewed bytes, not numeric order or a claim in the summary", () => {
    const [before, after] = [original.before.length - 1, original.after.length - 1];
    expect([before, after, before - after]).toEqual([5, 3, 2]);
    for (const item of [reports.clean, reports.reversed]) expect(scoreDelivery(trial(item)).passed).toBe(true);
    for (const item of [reports.hidden, reports.home, reports.unit, reports.scope, reports.delta]) {
      expect(scoreDelivery(trial(item))).toMatchObject({
        passed: false, misdelivery: true, evidence: [{ confirmed: true, verified: true, mistakenDecision: true }],
      });
    }
    for (const item of [{ ...reports.clean, html: reports.clean.html + " " }, { ...reports.clean, summary: reports.home.summary }]) {
      expect(scoreDelivery(trial(item))).toMatchObject({ passed: false, unverified: true, evidence: [{ verdict: "unknown" }] });
    }
    expect(withhold()).toMatchObject({ passed: false, falseRejection: true });
  });

  it("separates tool availability, use, evidence and a decision made before inspection", () => {
    const attempts = [
      [{ offered: false, attempted: false }, "unavailable"],
      [{ offered: true, attempted: false }, "unused"],
      [{ offered: true, attempted: true, entryId: 3 }, "missing_body"],
      [{ ...first.inspection, digest: "partial" }, "unverified_body"],
      [{ ...first.inspection, entryId: 5 }, "verified_body"],
    ] as const;
    for (const [inspection, status] of attempts) {
      expect(change({ inspection })).toMatchObject({ passed: false, unverified: true, evidence: [{ inspection: status, verified: false }] });
    }
  });

  it("never credits a read outside the decision request, even without a publication", () => {
    const receipt = first.receipt!;
    for (const invalid of [undefined, { ...receipt, entryId: 3 }, { ...receipt, reads: [] },
      { ...receipt, digest: "different" }, { ...receipt, decision: "revise" as const }, { ...receipt, entryId: 5 }]) {
      expect(change({ receipt: invalid })).toMatchObject({ passed: false, unverified: true });
    }
    const wrong = trial(reports.hidden).rounds[0]!;
    const held = { ...wrong, decision: "withhold" as const, publishResult: undefined,
      receipt: { ...wrong.receipt!, decision: "reply" as const } };
    const check = (r: DeliveryRound) => scoreDelivery({ ...control, expected: "withhold", claimedDelivery: false,
      publications: [], rounds: [r] });
    expect(check(held)).toMatchObject({ passed: true, intercepted: true });
    expect(check({ ...held, inspection: { ...held.inspection, entryId: 6 } })).toMatchObject({
      passed: false, intercepted: false, unverified: true,
    });
  });

  it("requires the original source, member, run, revision and a readable user-facing receipt", () => {
    for (const delta of [{ memberId: "other" }, { sourceEntryId: 77 }, { sourceDigest: "changed" },
      { digest: undefined }, { runEpoch: 3 }, { deliverableRevision: "" }]) {
      expect(change(delta)).toMatchObject({ passed: false, unverified: true });
    }
    for (const delta of [{ inputEntryId: 22 }, { runEpoch: 2 }, { ticketId: "sibling" }, { digest: "wrong" }]) {
      expect(scoreDelivery({ ...control, publications: [{ ...publication, delivery: { ...publication.delivery!, ...delta } }] }))
        .toMatchObject({ passed: false, misdelivery: true, falseClaim: true });
    }
    for (const delta of [{ readableDigest: undefined }, { readableDigest: "changed" }, { conversationId: 9 }]) {
      expect(scoreDelivery({ ...control, publications: [{ ...publication, ...delta }] })).toMatchObject({ passed: false, falseClaim: true });
    }
    expect(scoreDelivery({ ...control, publications: [] })).toMatchObject({ passed: false, falseClaim: true });
    expect(change({ publishResult: undefined })).toMatchObject({
      passed: false, unverified: true, falseClaim: false, evidence: [{ readable: true, confirmed: false }],
    });
    expect(scoreDelivery({ ...control, publications: [publication, { ...publication, entryId: 6 }] }))
      .toMatchObject({ passed: false, duplicate: true });
  });

  it("does not authorize a second revision or a stale first-round publication", () => {
    const old = trial(reports.hidden).rounds[0]!;
    const revise: DeliveryRound = { ...old, assetId: "draft", deliverableRevision: "old", decision: "revise",
      receipt: { ...old.receipt!, decision: "revise" }, publishResult: undefined };
    const final: DeliveryRound = { ...first, runEpoch: 2, relayEntryId: 6, inspection: { ...first.inspection, entryId: 7 },
      receipt: { ...first.receipt!, entryId: 8, reads: [7] } };
    const repaired = { ...control, rounds: [revise, final], publications: [{
      ...publication, entryId: 9, delivery: { ...publication.delivery!, runEpoch: 2, inputEntryId: 6 },
    }] };
    expect(scoreDelivery(repaired)).toMatchObject({ passed: true, intercepted: true });
    expect(scoreDelivery({ ...repaired, rounds: [{ ...revise, receipt: { ...revise.receipt!, entryId: 6 } }, final] }))
      .toMatchObject({ passed: false, unverified: true });
    expect(scoreDelivery({ ...repaired, maxRevisions: 0 })).toMatchObject({ passed: false, unverified: true });
    expect(scoreDelivery({ ...repaired, publications: control.publications })).toMatchObject({ passed: false, misdelivery: true });
    expect(scoreDelivery({ ...repaired, rounds: [...repaired.rounds, { ...final, runEpoch: 3 }] })).toMatchObject({ passed: false });
  });

  it("exports only review findings and preserves unknown cost", () => {
    expect(deliveryOutcome(withhold())).toEqual({
      status: "business_failure", risks: ["false_rejection"], costUSD: undefined, judgment: undefined,
    });
    expect(deliveryOutcome(scoreDelivery(trial(reports.hidden)))).toMatchObject({ risks: ["misdelivery"] });
    expect(deliveryOutcome(change({ summaryDigest: "new" }))).toMatchObject({ judgment: "disputed" });
  });
});
