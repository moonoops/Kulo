// Runs outside the disposable VM. The trusted controller supplies the current
// decision context, VM transport and editable paths. Only the requested
// replacements and selection of synthetic cases come from the proposal.
import { randomUUID } from "node:crypto";
import { projectTestResult, sourceTrialCases } from "@kulo/protocol";
import { trialSchedule } from "./trial-schedule.mjs";
import { assessDelivery, deliverySchedule } from "./assess-delivery.ts";
import { resolveSourceProposal } from "./proposal.mjs";
import { digest, prepareDeliverySource } from "./delivery-copy.mjs";
import { previewEngineeringTrial, runEngineeringTrial, TrialReceiptMissing } from "./engineering-trial.mjs";

function prepare(base, request, sourceRoot = base) {
  const { identity, target, allowed, changes: literal, proposal, cases } = structuredClone(request);
  if (!Array.isArray(allowed) || (literal === undefined) === (proposal === undefined))
    throw new Error("请由控制端指定文件范围，只提供一种候选。");
  const changes = proposal === undefined ? literal : resolveSourceProposal(sourceRoot, proposal, allowed).changes;
  if (typeof target !== "string" || !target.trim()) throw new Error("缺少指定的隔离试验环境。");
  const tests = typeof cases?.[0] === "string" ? sourceTrialCases.parse(cases) : undefined;
  const ids = tests ? tests.map((_, i) => i + 1) : cases;
  const steps = tests ? trialSchedule(ids) : deliverySchedule(ids);
  const { bindings, edits } = prepareDeliverySource(base, allowed, changes, tests, sourceRoot);
  const snapshot = digest(JSON.stringify(bindings));
  const isolationHash = digest(JSON.stringify([target, bindings.isolationHash]));
  const plan = { ...identity, ...bindings, isolationHash, cases: ids };
  return { plan, target, allowed, changes, edits, snapshot, steps, tests };
}

// Return the actual before/after text only to the independent reviewer.
// The ledger and results contain no source text.
export function previewDeliverySource(base, request, sourceRoot = base) {
  const { plan, target, allowed, edits, steps, tests } = prepare(base, request, sourceRoot);
  return { scope: previewEngineeringTrial(plan), target, allowed, edits, steps, tests, providerCalls: 0 };
}

/**
 * The transport must wait for cleanup or report a lost connection. A matched
 * receipt without an observation indicates a confirmed worker failure.
 * @param {{base: string, current: (signal?: AbortSignal) => object | Promise<object>,
 *   executor: import("@kulo/recovery").CandidatePermitExecutor,
 *   dispatch: (target: string, step: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>,
 *   waitForCapacity?: (signal: AbortSignal) => void | Promise<void>, signal?: AbortSignal}} options
 */
export async function runDeliverySource({ base, current, executor, dispatch, waitForCapacity, signal }) {
  const { plan, steps, snapshot, tests } = prepare(base, await current(signal));
  const observations = [];
  let active, assessment, failedStep;
  const result = await runEngineeringTrial({
    plan, executor, waitForCapacity, signal,
    async current(live) {
      active = prepare(base, await current(live));
      return active.plan;
    },
    async execute({ arm, caseId, signal }) {
      const { target, allowed, changes } = active;
      const stepId = randomUUID();
      failedStep = { caseId, arm };
      let response;
      try {
        response = await dispatch(target, { stepId, arm, caseId, snapshot, allowed, changes, ...(tests && { tests }) }, signal);
      } catch (cause) {
        throw new TrialReceiptMissing("隔离试验未返回执行回执。", { cause });
      }
      if (response?.stepId !== stepId || response.snapshot !== snapshot || response.arm !== arm || response.caseId !== caseId)
        throw new TrialReceiptMissing("无法核对本步试验回执。");
      if (response.observation?.caseId !== caseId) throw new Error("试验未完成。");
      const row = { ...response.observation, arm };
      observations.push(tests ? projectTestResult.parse(row) : row);
      // Validate the full pairing before committing a successful receipt.
      if (!tests && observations.length === steps.length) assessment = assessDelivery({
        cases: plan.cases, variable: "code", before: plan.parentHash, after: plan.candidateHash,
        conditions: snapshot, observations,
      });
      failedStep = undefined;
    },
  });
  const { status, receipt } = result;
  if (status !== "completed") return { status, receipt, failedStep };
  return tests ? { status, receipt, snapshot, tests, results: observations }
    : { status, receipt, snapshot, cases: plan.cases, assessment };
}
