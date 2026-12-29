// In a dedicated, disposable VirtualMac with the locked dependencies and
// built workspace: node --import tsx scripts/verify-evolver-candidate.mjs --disposable-vm --pair
// Use --suite for all six synthetic pairs or --cases=4,6 for an ordered subset.
// No real user inputs,
// inference endpoints, selected version or permanent approvals are accepted.
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openCandidatePermits } from "../packages/recovery/dist/index.js";
import { baseline, candidate } from "../tests/helpers/evolver-delivery-guidance.ts";
import { assessDelivery, AssessmentError, deliverySchedule, deliverySuite } from "./evolver/assess-delivery.ts";
import { digest, prepareDeliveryCopies } from "./evolver/delivery-copy.mjs";
import { previewEngineeringTrial } from "./evolver/engineering-trial.mjs";
import { runSourceTrial } from "./evolver/source-copy.mjs";
import { DeliveryProbeError } from "./evolver/run-probe.mjs";
import { probeCopy } from "./evolver/delivery-worker.mjs";
import { withTrialVolume, VolumeError } from "./evolver/volume.mjs";

const repo = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
const args = process.argv.slice(2);
const abort = new AbortController();
const stop = () => abort.abort();
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
let stage = "环境检查";

async function verify(volume, cases) {
  stage = "固定试验范围";
  const prepare = () => prepareDeliveryCopies(repo, candidate);
  const { bindings, review } = prepare();
  const plan = {
    ...bindings, cases, trialId: randomUUID(), decisionId: randomUUID(), sessionId: randomUUID(),
    ownerId: "synthetic-lab", roundId: randomUUID(), recoveryEpoch: randomUUID(), expiresAt: Date.now() + 12 * 60_000,
  };
  // Only the fixed synthetic command can issue this fixture permit, in the
  // temporary volume. It never uses the user's authorization database.
  const { authority, executor } = openCandidatePermits(join(volume, "ledger"));
  const scope = previewEngineeringTrial(plan);
  if (scope.purpose !== "trial") throw new Error();
  abort.signal.throwIfAborted();
  authority.decide(scope, "approved");
  stage = "核对试验范围与副本";
  const result = await runSourceTrial({
    plan, executor, signal: abort.signal, volume, prepare,
    async probe({ arm, root, caseId, signal }) {
      stage = "H" + caseId + " " + arm;
      try { return await probeCopy(volume, root, caseId, signal); }
      catch (error) {
        if (error instanceof DeliveryProbeError) stage += " " + error.message;
        throw error;
      }
    },
  });
  if (result.status !== "completed" || result.receipt?.status !== "succeeded" || !result.observations) {
    stage += "（" + result.status + "）";
    throw new Error();
  }
  stage = "独立复核";
  const assessment = assessDelivery({
    observations: result.observations.map(({ caseId, arm, observation }) => {
      if (observation?.caseId !== caseId) throw new Error();
      return { ...observation, arm };
    }), cases, before: digest(baseline), after: digest(candidate),
    conditions: digest(JSON.stringify(bindings)),
  });
  if (assessment.passed !== cases.length * 2 || assessment.total !== cases.length * 2 ||
      assessment.outcome !== "retain_baseline") throw new Error();
  stage = "清理临时卷";
  return { ...assessment, cases, ...bindings, review, fixture: "synthetic", memberFiles: "fixture", network: "loopback", providerCalls: 0 };
}

try {
  if (args.length !== 2 || args[0] !== "--disposable-vm") throw new Error();
  const selected = /^--cases=(\d+(?:,\d+)*)$/.exec(args[1]);
  const cases = args[1] === "--pair" ? [1] : args[1] === "--suite" ? deliverySuite : selected?.[1].split(",").map(Number);
  deliverySchedule(cases);
  const summary = await withTrialVolume(volume => verify(volume, cases));
  abort.signal.throwIfAborted();
  console.log(JSON.stringify(summary));
} catch (error) {
  if (error instanceof VolumeError || error instanceof AssessmentError || error?.code === "invalid_cases") console.error(error.message);
  else if (abort.signal.aborted) console.error("已取消试验，未采纳任何改动。");
  else console.error("离线对照未通过，停止于 " + stage);
  process.exitCode = 1;
} finally {
  process.off("SIGINT", stop);
  process.off("SIGTERM", stop);
}
