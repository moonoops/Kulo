import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { openCandidatePermits } from "@kulo/recovery";
import { describe, expect, it } from "vitest";
import { previewOfflineComparison, runOfflineComparison, type OfflineComparison } from "../packages/hub/src/evolver-offline.js";
import { useTempDir } from "./helpers/temp-env.js";

// Independent expected results are kept out of the input. These are synthetic
// regressions, not an estimate of how often anyone's model will be correct.
function fixture() {
  const plan: OfflineComparison = {
    trialId: randomUUID(), decisionId: randomUUID(), ownerId: "test-owner", sessionId: "private",
    sourceEntry: "turn-1", scopeVersion: "recipient-1", parentBuild: "v1", recoveryEpoch: "initial",
    expiresAt: Date.now() + 60_000, timeoutMs: 2000, repetitions: 1,
    baseline: 'return JSON.stringify(JSON.parse(input).filter(x => x.quoted).length);',
    candidate: 'return JSON.stringify(JSON.parse(input).filter(x => x.publication).length);',
    cases: [
      { group: "incident", input: JSON.stringify([{ publication: true }, {}, { publication: true }, {}, {}]), expected: "2" },
      { group: "control", input: JSON.stringify([{ publication: true, quoted: true }]), expected: "1" },
      { group: "no proof", input: JSON.stringify([{ toolOk: true }]), expected: "0" },
    ],
  };
  const permits = openCandidatePermits(join(useTempDir("offline-evolver"), "permits"));
  const preview = previewOfflineComparison(plan);
  const execute = (proposed = plan, current = () => plan) =>
    runOfflineComparison({ plan: proposed, current, executor: permits.executor });
  return { plan, preview, execute, ...permits };
}
describe.runIf(process.platform === "darwin")("Evolver trusted offline comparison", () => {
  it("compares interleaved independent cases after one decision, without activation or payload disclosure", async () => {
    const { plan, preview, execute, authority } = fixture();
    expect(preview).toMatchObject({ requests: 6, modelCalls: 0, network: false, timeoutMs: 12_000 });
    expect((await execute()).status).toBe("denied");
    authority.decide(preview.scope, "approved");
    for (const p of [{ candidate: "return input" }, { parentBuild: "v2" }, { scopeVersion: "other" },
      { cases: [{ ...plan.cases[0]!, expected: "9" }, ...plan.cases.slice(1)] }]) {
      const other = { ...plan, ...p };
      expect((await execute(other, () => other)).status).toBe("denied");
    }
    const result = await execute();
    expect(result.status).toBe("completed");
    expect(result.report).toMatchObject({ outcome: "retain_baseline", evaluated: 3,
      splits: { regression: { evaluated: 3, baseline: 2, candidate: 3 } }, improved: [{ caseId: 1 }], regressed: [] });
    expect(JSON.stringify([preview, result])).not.toMatch(/test-owner|private|turn-1|toolOk|publication|quoted|JSON.parse|incident/);
    expect((await execute()).status).toBe("denied");
  });
  it("withholds results if the owner, recovery generation or approved plan changes before scoring", async () => {
    const { plan, preview, execute, authority } = fixture();
    authority.decide(preview.scope, "approved");
    let count = 0;
    const out = await execute(plan, () => ++count <= 1 ? plan : { ...plan, recoveryEpoch: "new" });
    expect(out.status).not.toBe("completed");
    expect(out.report).toBeUndefined();
    expect((await execute()).status).toBe("denied");
  });
  it("counts the same isolated input once even if two labels describe it as independent", async () => {
    const { plan, execute, authority } = fixture();
    const first = plan.cases[0]!;
    const duplicate = { ...plan, cases: [first, { ...first, group: "other" }] };
    authority.decide(previewOfflineComparison(duplicate).scope, "approved");
    const result = await execute(duplicate, () => duplicate);
    expect(result.report?.splits.regression).toMatchObject({ evaluated: 2, groups: 1 });
    expect(result.report?.issues).not.toContain("unverified");
  });
});
