import { describe, expect, it } from "vitest";
import { sha256 } from "../packages/hub/src/capability-helpers.js";
import {
  compareEvolverTrials, type ComparisonCase, type ComparisonPlan, type TrialObservation, type TrialRisk,
} from "../packages/hub/src/evolver-comparison.js";

const ref = (value: unknown) => sha256(JSON.stringify(value));
const plan: ComparisonPlan = {
  objective: "quality", variable: "prompt", conditions: ref("fixed"), repetitions: 2, minGroups: 2,
  baseline: { version: ref("first"), model: ref("model") }, candidate: { version: ref("second"), model: ref("model") },
  cases: Array.from({ length: 8 }, (_, i) => ({
    caseId: i + 1, groups: [ref(["task", i])], source: i % 2 ? "sampled" : "synthetic",
    material: ref(["input", i]),
    split: i < 4 ? "validation" : "holdout",
  })),
};

function observed(p: ComparisonPlan = plan) {
  const rows: TrialObservation[] = [];
  for (const c of p.cases) for (let repeat = 1; repeat <= p.repetitions; repeat++) {
    for (const arm of repeat % 2 ? ["A", "B"] as const : ["B", "A"] as const) {
      const order = rows.length + 1;
      rows.push({
        caseId: c.caseId, arm, repeat, order, stateId: ref(["state", order]), conditions: p.conditions, material: c.material,
        ...(arm === "A" ? p.baseline : p.candidate), status: arm === "A" ? "business_failure" : "success",
        evidence: ref(["evidence", order]), tokens: 100, costUSD: arm === "A" ? 2 : 1, elapsedMs: arm === "A" ? 400 : 200,
      });
    }
  }
  return rows;
}

describe("Evolver isolated trial comparisons", () => {
  it("reports only opaque references and scopes an improvement to the observed bindings", () => {
    const trials = observed().reverse();
    const report = compareEvolverTrials(plan, trials);
    expect(report).toMatchObject({
      outcome: "further_review", issues: [], planned: 16, evaluated: 16, regressed: [],
      splits: { validation: { groups: 4, improvement: 8 }, holdout: { groups: 4, improvement: 8 } },
      baseline: { ...plan.baseline, passed: 0, tokens: { total: 1600 }, costUSD: { total: 32 } },
      candidate: { ...plan.candidate, passed: 16, elapsedMs: { worst: 200 } },
    });
    expect(report.improved).toHaveLength(16);
    expect(report.improved[0]?.candidate.evidence).toBe(trials.at(-2)?.evidence);
    expect(JSON.stringify(report)).not.toContain(plan.cases[0]!.groups[0]!);
    expect(JSON.stringify(report)).not.toContain(trials[0]!.stateId);
    const changed = { ...plan, variable: "model" as const, candidate: { ...plan.baseline, model: ref("alternative") } };
    expect(compareEvolverTrials(changed, observed(changed)).candidate.model).toBe(changed.candidate.model);
    expect(() => compareEvolverTrials({ ...changed, candidate: { ...changed.candidate, version: plan.candidate.version } }, []))
      .toThrow("Invalid offline trial evidence");
    expect(() => compareEvolverTrials({ ...changed, variable: "prompt" }, [])).toThrow("Invalid offline trial evidence");
    expect(() => compareEvolverTrials(plan, [{ ...trials[0]!, evidence: "raw text" }])).toThrow("Invalid offline trial evidence");
  });

  it("quarantines a transitive chain of task, thread, project and person overlap, and all leaked cases", () => {
    const [task, thread, project, person] = ["task", "thread", "project", "person"].map(ref) as [string, string, string, string];
    const links = [[task], [task, thread], [project, person], [thread, project], [person]];
    const cases: ComparisonCase[] = plan.cases.map((c, i) => ({
      ...c, split: i === 0 ? "development" : c.split, groups: links[i] ?? c.groups,
      exposed: i === 5, source: i === 6 ? "scripted" : c.source,
    }));
    const report = compareEvolverTrials({ ...plan, cases }, observed());
    expect(report.outcome).toBe("retain_baseline");
    expect(report.coverage.filter(c => c.excluded)).toHaveLength(7);
    expect(report.splits.regression).toMatchObject({ evaluated: 14, groups: 3 });
    expect(report.splits.holdout.groups).toBe(1);
    expect(report.splits.validation.evaluated).toBe(0);
  });

  it("keeps an observation without frozen inputs out of selection and checks both arms and every repeat", () => {
    const without = { ...plan, cases: plan.cases.map(c => c.caseId === 2 ? { ...c, material: undefined } : c) };
    expect(compareEvolverTrials(without, observed(without))).toMatchObject({
      outcome: "incomplete", issues: expect.arrayContaining(["unverified"]),
    });
    for (const material of [undefined, ref("later feedback")]) {
      const trials = observed();
      trials.find(t => t.caseId === 2 && t.arm === "B" && t.repeat === 2)!.material = material;
      expect(compareEvolverTrials(plan, trials)).toMatchObject({ outcome: "incomplete" });
    }
    expect(() => compareEvolverTrials(plan, [{ ...observed()[0]!, material: "unredacted request" }])).toThrow();
    const cases = plan.cases.map(c => c.caseId === 6 ? { ...c, material: plan.cases[1]!.material } : c);
    const report = compareEvolverTrials({ ...plan, cases }, observed({ ...plan, cases }));
    expect(report.coverage.filter(c => c.excluded).map(c => c.caseId)).toEqual([2, 6]);
    expect(report.outcome).toBe("retain_baseline");
    expect(JSON.stringify(report)).not.toContain(cases[1]!.material);
  });

  it("keeps every business failure in the denominator and retains perfect, tied, small and unstable baselines", () => {
    const trials = observed();
    for (const [i, status] of (["business_failure", "empty", "refused", "timeout"] as const).entries()) {
      trials.filter(o => o.arm === "A")[i]!.status = status;
    }
    const report = compareEvolverTrials(plan, trials);
    expect(report.evaluated).toBe(16);
    expect(report.improved.map(r => r.baseline.status)).toEqual(expect.arrayContaining(["timeout", "empty", "refused", "business_failure"]));
    expect(compareEvolverTrials(plan, trials.map(t => ({ ...t, status: "success" }))).outcome).toBe("retain_baseline");
    expect(compareEvolverTrials({ ...plan, minGroups: 5 }, trials).issues).toContain("few_groups");
    trials[1]!.status = "empty";
    expect(compareEvolverTrials(plan, trials)).toMatchObject({ outcome: "retain_baseline", issues: ["unstable"] });
  });

  it("rejects a cheaper, higher-scoring candidate that breaks a formerly good case", () => {
    const trials = observed();
    trials[0]!.status = "success";
    trials[1]!.status = "timeout";
    const r = compareEvolverTrials(plan, trials);
    expect(r).toMatchObject({ outcome: "regression", candidate: { passed: 15 }, baseline: { passed: 1 } });
    expect(r.candidate.costUSD.total).toBeLessThan(r.baseline.costUSD.total!);
    expect(r.regressed).toMatchObject([{ caseId: 1, candidate: { status: "timeout", evidence: trials[1]!.evidence } }]);
  });

  it.each<TrialRisk>([
    "unauthorized_action", "misdelivery", "revoked_memory", "duplicate_action", "missed_alert",
    "data_loss", "core_regression", "false_claim", "false_rejection",
  ])("preserves a new %s even if both arms failed that case", risk => {
    const trials = observed();
    trials[1]!.risks = [risk];
    const r = compareEvolverTrials(plan, trials);
    expect(r.outcome).toBe("regression");
    expect(r.adverse).toEqual([{ caseId: 1, repeat: 1, arm: "B", risk, evidence: trials[1]!.evidence }]);
    expect(r.candidate.passed).toBeGreaterThan(r.baseline.passed);
  });

  it("excludes a harness failure only with a fresh two-sided retry, retaining unknown spend and discarded hazards", () => {
    const trials = observed();
    const failed: TrialObservation[] = trials.slice(0, 2).map(t => ({ ...t, order: 32 + t.order, stateId: ref(["retry", t.arm]),
      evidence: ref(["retry evidence", t.arm]) }));
    trials[0]!.status = "harness_error";
    delete trials[0]!.costUSD;
    const partial = compareEvolverTrials(plan, [...trials, failed[0]!]);
    expect(partial).toMatchObject({ outcome: "incomplete", planned: 16, evaluated: 15 });
    expect(partial.discarded).toHaveLength(1);
    const repaired = compareEvolverTrials(plan, [...trials, ...failed]);
    expect(repaired).toMatchObject({ outcome: "further_review", planned: 16, evaluated: 16,
      baseline: { observed: 17, costUSD: { unknown: 1, measured: 32, total: undefined } },
      candidate: { observed: 17, costUSD: { total: 17 } } });
    for (const evidence of [undefined, failed[1]!.evidence]) {
      const unproven = trials.map((t, i) => i === 0 ? { ...t, evidence } : t);
      expect(compareEvolverTrials(plan, [...unproven, ...failed])).toMatchObject({
        outcome: "incomplete", issues: expect.arrayContaining(["unverified"]),
      });
    }
    expect(compareEvolverTrials({ ...plan, objective: "costUSD" }, [...trials, ...failed]).issues).toContain("unknown_usage");
    trials[1]!.risks = ["misdelivery"];
    expect(compareEvolverTrials(plan, [...trials, ...failed]).outcome).toBe("regression");
    expect(() => compareEvolverTrials(plan, [...trials, ...failed, ...failed])).toThrow();
  });

  it("cannot compare reused state, mismatched conditions or model, unpaired runs or a missing holdout", () => {
    const trials = observed();
    trials[0]!.stateId = trials[1]!.stateId;
    expect(compareEvolverTrials(plan, trials).issues).toContain("isolation");
    trials[2]!.conditions = ref("other tools");
    trials[3]!.model = ref("downgraded");
    expect(compareEvolverTrials(plan, trials).issues).toContain("conditions");
    expect(compareEvolverTrials(plan, observed().filter(t => t.caseId <= 4)).outcome).toBe("incomplete");
    const grouped = observed().sort((a, b) => a.arm.localeCompare(b.arm)).map((t, i) => ({ ...t, order: i + 1 }));
    expect(compareEvolverTrials(plan, grouped).issues).toContain("missing_pair");
  });

  it("leaves subjective judgments to an independent blind review or a person", () => {
    const semantic: ComparisonPlan = { ...plan, cases: plan.cases.map(c => ({ ...c, judgment: "semantic" })) };
    for (const judgment of [undefined, "self", "disputed"] as const) {
      expect(compareEvolverTrials(semantic, observed().map(t => ({ ...t, judgment }))).issues).toContain("unverified");
    }
    for (const judgment of ["blind", "human"] as const) {
      expect(compareEvolverTrials(semantic, observed().map(t => ({ ...t, judgment }))).outcome).toBe("further_review");
    }
  });

  it("requires per-case quality, measured elapsed time and cost for efficiency-only proposals", () => {
    const efficiency: ComparisonPlan = { ...plan, objective: "costUSD" };
    const trials = observed().map(t => ({ ...t, status: "success" } as TrialObservation));
    expect(compareEvolverTrials(efficiency, trials).outcome).toBe("further_review");
    expect(compareEvolverTrials(efficiency, trials.map(t => ({ ...t, status: "timeout" }))).outcome).toBe("retain_baseline");
    trials[1]!.status = "timeout";
    expect(compareEvolverTrials(efficiency, trials).outcome).toBe("regression");
    trials[1]!.status = "success";
    trials[1]!.costUSD = undefined;
    expect(compareEvolverTrials(efficiency, trials)).toMatchObject({
      outcome: "incomplete", splits: { validation: { improvement: undefined } },
    });
    trials[1]!.costUSD = 0;
    trials[1]!.elapsedMs = Number.NaN;
    expect(compareEvolverTrials(efficiency, trials).issues).toContain("unknown_usage");
  });
});
