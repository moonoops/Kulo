import {
  trustedExecutor, type CandidatePermitExecutor, type CandidatePermitScope, type CandidatePermitReceipt,
} from "./candidate-permits.js";
import { isolatedScope, ISOLATION, ISOLATION_HASH, runIsolatedCandidate } from "./isolated-candidate.js";
import { fail, sha256 } from "./manifest.js";

export interface OfflineTrialItem { readonly script: string; readonly input: string; readonly timeoutMs?: number }
export interface OfflineTrialPlan { trialId: string; items: readonly OfflineTrialItem[] }
export interface OfflineTrialSample {
  readonly index: number;
  readonly status: "completed" | "timed_out" | "failed" | "refused";
  readonly elapsedMs: number;
  readonly isolationHash: string;
}
export interface ApprovedOfflineTrial extends OfflineTrialPlan {
  executor: CandidatePermitExecutor;
  scope: CandidatePermitScope;
  signal?: AbortSignal;
  revalidate?: (scope: Readonly<CandidatePermitScope>, index: number, phase: "before" | "after") => boolean | Promise<boolean>;
  score: (index: number, output: string | undefined, sample: OfflineTrialSample) => void | Promise<void>;
}
export interface OfflineTrialResult {
  readonly status: "completed" | "denied" | "cancelled" | "failed" | "unavailable";
  readonly receipt: CandidatePermitReceipt;
  readonly completed: number;
  readonly samples: readonly OfflineTrialSample[];
  readonly elapsedMs: number;
  readonly isolationHash: string;
}

const hash = (...args: unknown[]) => sha256(JSON.stringify(args));
function snapshot({ trialId, items }: OfflineTrialPlan) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 16) fail("invalid_trial", "单次离线试验需要 1 至 16 项。");
  let totalTimeoutMs = 0;
  const tasks = Array.from(items, item => {
    const { script, input, timeoutMs } = item ?? {};
    const scope = isolatedScope(trialId, script, input, timeoutMs);
    if (!scope || (totalTimeoutMs += scope.timeoutMs) > 120_000) fail("invalid_trial", "离线材料或累计时限无效。");
    return { script, input, scope };
  });
  const digests = Object.freeze(tasks.map(({ scope: { scriptHash, inputHash, timeoutMs } }) =>
    Object.freeze({ scriptHash, inputHash, timeoutMs })));
  const preview = Object.freeze({
    trialId, items: digests, totalTimeoutMs, isolation: ISOLATION, isolationHash: ISOLATION_HASH,
    contentHash: hash("offline-content", digests),
    sourceHash: hash("offline-inputs", digests.map(d => d.inputHash)),
    targetHash: hash("offline-target", trialId, ISOLATION, ISOLATION_HASH, digests.length, totalTimeoutMs),
  });
  return { tasks, preview };
}

/** Read-only. The trusted owner view independently displays the plan, audience and exact diff. */
export const previewOfflineTrial = (plan: OfflineTrialPlan) => snapshot(plan).preview;

/** One consumed trial decision covers precisely this ordered sample set. No activation capability. */
export async function runApprovedOfflineTrial(opts: ApprovedOfflineTrial): Promise<OfflineTrialResult> {
  const { executor, score, revalidate, trialId } = opts;
  const scope = Object.freeze({ ...opts.scope });
  const samples: OfflineTrialSample[] = [], start = performance.now();
  const report = (status: OfflineTrialResult["status"], receipt: CandidatePermitReceipt): OfflineTrialResult =>
    Object.freeze({
      status, receipt, completed: samples.length, samples: Object.freeze([...samples]),
      elapsedMs: Math.max(0, Math.round(performance.now() - start)), isolationHash: ISOLATION_HASH,
    });
  const reject = () => report("denied", { status: "stale", outcome: "not_started" });
  if (scope.purpose !== "trial" || !trustedExecutor(executor) || typeof score !== "function") return reject();
  let plan: ReturnType<typeof snapshot>;
  try { plan = snapshot({ trialId, items: opts.items }); }
  catch { return reject(); }
  const { preview, tasks } = plan;
  if (scope.contentHash !== preview.contentHash || scope.sourceHash !== preview.sourceHash || scope.targetHash !== preview.targetHash) {
    return reject();
  }
  const claim = executor.claim(scope);
  if (!claim.granted) return report("denied", claim.receipt);
  const signal = opts.signal ? AbortSignal.any([opts.signal, claim.signal]) : claim.signal;
  let dispatched = false, scoring = false;
  const stop = (status: OfflineTrialResult["status"]) => report(status, claim.finish(scoring ? "unknown" : dispatched ? "failed" : "not_started"));
  const authorized = async (index: number, phase: "before" | "after") => {
    if (signal.aborted) return false;
    if (revalidate && await revalidate(scope, index, phase) !== true) return false;
    return executor.inspect(scope).status === "running" && !signal.aborted;
  };
  try {
    for (const [index, task] of tasks.entries()) {
      if (!await authorized(index, "before")) return stop(signal.aborted ? "cancelled" : "denied");
      const outcome = await runIsolatedCandidate({
        trialId, script: task.script, input: task.input, timeoutMs: task.scope.timeoutMs, signal,
        authorize: async actual => !signal.aborted && actual.trialId === trialId && actual.isolation === preview.isolation &&
          actual.scriptHash === task.scope.scriptHash && actual.inputHash === task.scope.inputHash &&
          actual.timeoutMs === task.scope.timeoutMs && executor.inspect(scope).status === "running",
        beforeDispatch: () => {
          if (executor.inspect(scope).status !== "running" || signal.aborted) return false;
          dispatched = true;
          return true;
        },
      });
      if (!("elapsedMs" in outcome)) return stop(outcome.status);
      if (!await authorized(index, "after")) return stop(signal.aborted ? "cancelled" : "denied");
      const sample = Object.freeze({ index, status: outcome.status, elapsedMs: outcome.elapsedMs, isolationHash: ISOLATION_HASH });
      scoring = true;
      await score(index, outcome.status === "completed" ? outcome.output : undefined, sample);
      scoring = false;
      samples.push(sample);
    }
    if (signal.aborted || executor.inspect(scope).status !== "running") return stop("cancelled");
    const receipt = claim.finish("succeeded");
    return report(receipt.status === "succeeded" ? "completed" : "cancelled", receipt);
  } catch { return stop(signal.aborted ? "cancelled" : "failed"); }
}
