import { createHash } from "node:crypto";
import { previewOfflineTrial, runApprovedOfflineTrial, type CandidatePermitExecutor, type CandidatePermitScope } from "@kulo/recovery";
import { compareEvolverTrials, type TrialObservation } from "./evolver-comparison.js";

/** Trusted offline controller only. A model can suggest a function. It cannot
 * supply owner fields, expected answers, the evaluator or an execution permit.
 * The only supported material here is an operator-authored synthetic test. */
export interface OfflineComparison {
  trialId: string; decisionId: string; ownerId: string; sessionId: string; sourceEntry: string;
  scopeVersion: string; parentBuild: string; recoveryEpoch: string; expiresAt: number;
  baseline: string; candidate: string; repetitions: number; timeoutMs: number;
  cases: readonly { group: string; input: string; expected: string }[];
}
const hash = (...fields: unknown[]) => createHash("sha256").update(JSON.stringify(fields)).digest("hex");
const valid = (v: unknown) => typeof v === "string" && v.trim().length > 0;
const check = (valid: boolean) => { if (!valid) throw new Error("无法核对本次离线对照的内容或范围。"); };

function prepare(p: OfflineComparison) {
  check([p.ownerId, p.sessionId, p.sourceEntry, p.scopeVersion, p.parentBuild, p.recoveryEpoch, p.decisionId, p.trialId].every(valid)
    && Number.isSafeInteger(p.expiresAt) && p.expiresAt > 0 && Number.isSafeInteger(p.timeoutMs)
    && Number.isInteger(p.repetitions) && p.repetitions > 0 && p.baseline !== p.candidate
    && Array.isArray(p.cases) && p.cases.length > 0 && p.cases.length * p.repetitions <= 8);
  const cases = p.cases.map(({ group, expected, input }, i) => {
    check(valid(group) && typeof expected === "string" && Buffer.byteLength(expected) <= 64 * 1024 && typeof input === "string");
    return { caseId: i + 1, source: "synthetic" as const, split: "regression" as const, groups: [hash("group", group)] };
  });
  const pairs = Array.from({ length: p.repetitions }, (_, index) => cases.flatMap(({ caseId }) => {
    const order = (index + caseId) % 2 === 1 ? ["A", "B"] as const : ["B", "A"] as const;
    return order.map(arm => ({ caseId, arm, repeat: index + 1 }));
  })).flat();
  const items = pairs.map(({ caseId, arm }) => ({ script: arm === "A" ? p.baseline : p.candidate,
    input: p.cases[caseId - 1]!.input, timeoutMs: p.timeoutMs }));
  const preview = previewOfflineTrial({ trialId: p.trialId, items });
  const expected = p.cases.map(c => hash("answer", c.expected));
  const evaluation = hash("exact-utf8-v1", p.parentBuild, p.repetitions, cases, expected, pairs);
  const scope: CandidatePermitScope = {
    decisionId: p.decisionId, purpose: "trial", ownerId: hash("owner", p.ownerId), sessionId: hash("chat", p.sessionId),
    roundId: hash("turn", p.sourceEntry), contentHash: preview.contentHash, sourceHash: preview.sourceHash,
    targetHash: preview.targetHash, audienceHash: hash("local", p.scopeVersion), expiresAt: p.expiresAt,
    policyVersion: evaluation, recoveryEpoch: hash("recovery", p.recoveryEpoch),
  };
  const conditions = hash(preview.isolationHash, preview.sourceHash, preview.targetHash, evaluation);
  const model = hash("offline-no-provider", preview.isolationHash);
  // The recovery runner verifies each of these ordered input hashes against
  // the approved source at dispatch. Use that same identity when grouping.
  const material = preview.items.map(item => item.inputHash);
  const plan = { baseline: { version: preview.items[0]!.scriptHash, model }, candidate: { version: preview.items[1]!.scriptHash, model },
    variable: "code" as const, objective: "quality" as const, conditions, repetitions: p.repetitions, minGroups: 1,
    cases: cases.map((c, i) => ({ ...c, material: material[2 * i]! })) };
  return {
    items, material, expected, pairs, plan,
    view: { scope: Object.freeze(scope), network: false, modelCalls: 0, requests: items.length, timeoutMs: preview.totalTimeoutMs,
      before: plan.baseline.version, after: plan.candidate.version, isolation: preview.isolation },
  };
}

// The independent owner surface displays the actual diff and data scope. These
// receipts contain only comparison metadata, never code, answers or outputs.
export const previewOfflineComparison = (p: OfflineComparison) => prepare(p).view;

export async function runOfflineComparison(opts: {
  plan: OfflineComparison; executor: CandidatePermitExecutor;
  current: () => OfflineComparison | undefined | Promise<OfflineComparison | undefined>; signal?: AbortSignal;
}) {
  const trialId = opts.plan.trialId;
  const { items, material, expected, pairs, plan, view: { scope } } = prepare(opts.plan);
  const rows: TrialObservation[] = [];
  const revalidate = async () => {
    const fresh = await opts.current();
    return !!fresh && hash(previewOfflineComparison(fresh).scope) === hash(scope);
  };
  const result = await runApprovedOfflineTrial({
    trialId, executor: opts.executor, scope, items, signal: opts.signal, revalidate,
    score(index, output, sample) {
      const pair = pairs[index]!;
      const arm = pair.arm === "A" ? plan.baseline : plan.candidate;
      const answer = hash("answer", output);
      const status = sample.status === "timed_out" ? "timeout" : sample.status === "refused" ? "refused"
        : sample.status === "failed" ? "business_failure" : !output?.trim() ? "empty"
        : expected[pair.caseId - 1] === answer ? "success" : "business_failure";
      rows.push({ ...pair, ...arm, order: index + 1, status, material: material[sample.index],
        stateId: hash(trialId, sample.isolationHash, sample.index), conditions: plan.conditions,
        elapsedMs: sample.elapsedMs, evidence: hash(scope, pair, answer, sample), tokens: 0, costUSD: 0 });
    },
  });
  if (result.status !== "completed") return { status: result.status, completed: result.completed };
  if (opts.signal?.aborted || !await revalidate() || opts.executor.inspect(scope).status !== "succeeded") {
    return { status: "denied" as const, completed: result.completed };
  }
  return { status: result.status, completed: result.completed, report: compareEvolverTrials(plan, rows) };
}
