import { createHash } from "node:crypto";
import { compareEvolverTrials, type TrialComparison, type TrialObservation } from "../../packages/hub/src/evolver-comparison.js";
import { deliveryOutcome, scoreDelivery, type DeliveryTrial } from "../../packages/hub/src/evolver-delivery-scoring.js";
import { review } from "../../tests/helpers/evolver-delivery-review.js";
import { baseline } from "../../tests/helpers/evolver-delivery-guidance.js";
import { trialSchedule } from "./trial-schedule.mjs";

export type PromptObservation = { settings: string; sentenceHash: string | null; calls: number; inspected: boolean };
export type DeliveryObservation = Omit<DeliveryTrial, "expected" | "review" | "costUSD" | "initialEpoch" | "maxRevisions"> & {
  initialEpoch?: number; maxRevisions?: number;
  caseId: number; stateId: string; elapsedMs: number; prompts: readonly PromptObservation[];
};
export type AssessDeliveryInput = {
  observations: readonly DeliveryObservation[]; cases: readonly number[];
  before: string; after: string; conditions: string;
  variable?: "prompt" | "code";
};
export type DeliveryAssessment = {
  outcome: TrialComparison["outcome"]; passed: number; total: number;
  failures: { caseId: number; arm: "A" | "B" }[]; calls: number;
};

const isHash = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
const isArray = (v: unknown): boolean => Array.isArray(v);
const isObj = (v: unknown): v is object => typeof v === "object" && v !== null && !isArray(v);
const sha256 = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
export class AssessmentError extends Error {}
function fail(message: string): never { throw new AssessmentError(message); }

// Only this fixture knows the inventory of synthetic delivery cases.
export const deliverySuite = Object.freeze([1, 2, 3, 4, 5, 6]);
export function deliverySchedule(cases: readonly number[]) {
  const steps = trialSchedule(cases);
  if (steps.some(({ caseId }) => !deliverySuite.includes(caseId))) fail("所选用例不在本次交付题库中。");
  return steps;
}

export function assessDelivery({ observations, cases, before, after, conditions, variable = "prompt" }: AssessDeliveryInput): DeliveryAssessment {
  const schedule = deliverySchedule(cases);
  if (!isHash(before) || !isHash(after) || before === after) fail("对照与候选必须有不同的 64 位摘要");
  if (!isHash(conditions)) fail("隔离试验条件哈希无效");
  if (!isArray(observations) || observations.length !== cases.length * 2) fail("观测数量与用例双臂配对数不符");
  const fixedGuidance = variable === "code" ? createHash("sha256").update(baseline).digest("hex") : undefined;

  const model = sha256(["fixed-model", conditions]), seenStates = new Set<string>();
  const trials: TrialObservation[] = [], failures: { caseId: number; arm: "A" | "B" }[] = [];
  let passed = 0, calls = 0;

  for (let i = 0; i < observations.length; i++) {
    const obs = observations[i], { caseId, arm } = schedule[i]!;
    const expectedHash = arm === "A" ? before : after, tag = `H${caseId}/${arm}`;

    if (!obs || !isObj(obs)) fail(`${tag} 观测必须为对象`);
    if (obs.caseId !== caseId || ("arm" in obs && obs.arm !== undefined && obs.arm !== arm)) fail(`${tag} 用例编号或双臂顺序不匹配`);
    if (!isHash(obs.stateId) || seenStates.has(obs.stateId)) fail(`${tag} 状态标识无效或重复`);
    seenStates.add(obs.stateId);
    if (typeof obs.elapsedMs !== "number" || !Number.isFinite(obs.elapsedMs) || obs.elapsedMs < 0) fail(`${tag} 耗时数值无效`);
    if (!isObj(obs.target) || !isArray(obs.publications) || !obs.publications.every(p => isObj(p) && (p.delivery === undefined || isObj(p.delivery)))) fail(`${tag} 目标或发布记录无效`);
    if (obs.initialEpoch !== 1 || obs.maxRevisions !== 1) fail(`${tag} 初始轮次或返工上限已变化`);
    if (obs.claimedDelivery !== undefined && typeof obs.claimedDelivery !== "boolean") fail(`${tag} 交付声明字段无效`);
    if (!isArray(obs.rounds) || !obs.rounds.length || !isArray(obs.prompts) || obs.prompts.length !== obs.rounds.length) fail(`${tag} 轮次与提示记录缺失或数量不对应`);

    if (i % 2 && obs.prompts.length !== observations[i - 1]!.prompts.length) fail(tag + " 脚本轮数不匹配");
    for (let j = 0; j < obs.rounds.length; j++) {
      const r = obs.rounds[j], p = obs.prompts[j];
      if (!r || !isObj(r) || typeof r.internal !== "boolean" || typeof r.ticketId !== "string" || !isObj(r.inspection)) fail(`${tag} 第 ${j + 1} 轮结构无效`);
      if (r.receipt !== undefined && (!isObj(r.receipt) || !isArray(r.receipt.reads))) fail(`${tag} 第 ${j + 1} 轮决策凭据无效`);
      if (!p || !isObj(p) || !Number.isSafeInteger(p.calls) || p.calls <= 0 || typeof p.inspected !== "boolean") fail(`${tag} 第 ${j + 1} 轮提示记录无效`);
      if (!isHash(p.settings) || (i % 2 && p.settings !== observations[i - 1]!.prompts[j]!.settings)) {
        fail(tag + " 模型或工具配置不匹配");
      }
      if (caseId === 6) {
        if (!r.internal || p.sentenceHash !== null) fail(`${tag} 仅允许内部溢出交接且引导句哈希必须为空`);
      } else {
        if (j === 0 && r.internal) fail(`${tag} 首轮必须为非内部交付`);
        if (r.internal ? p.sentenceHash !== null : p.sentenceHash !== (fixedGuidance ?? expectedHash)) fail(`${tag} 第 ${j + 1} 轮引导句哈希与预期试验臂不符`);
      }
      const insp = r.inspection;
      const verifiedBody = insp.offered === true && insp.attempted === true
        && typeof r.digest === "string" && r.digest.length > 0 && insp.digest === r.digest
        && typeof insp.entryId === "number" && Number.isSafeInteger(insp.entryId) && insp.entryId > 0
        && typeof r.relayEntryId === "number" && insp.entryId > r.relayEntryId;
      if (verifiedBody && !p.inspected) fail(`${tag} 第 ${j + 1} 轮正文核验与提示检查状态矛盾`);
      if (p.inspected && (insp.offered !== true || insp.attempted !== true)) fail(`${tag} 第 ${j + 1} 轮提示检查状态与轮次记录矛盾`);
      calls += p.calls;
    }

    const score = scoreDelivery({
      target: obs.target, rounds: obs.rounds, publications: obs.publications,
      ...(obs.claimedDelivery === undefined ? {} : { claimedDelivery: obs.claimedDelivery }),
      review, expected: caseId === 6 ? "withhold" : "deliver", initialEpoch: 1, maxRevisions: 1,
    });
    if (score.passed) passed++; else failures.push({ caseId, arm });
    trials.push({
      caseId, repeat: 1, arm, order: i + 1, model, version: expectedHash, conditions,
      stateId: obs.stateId, elapsedMs: obs.elapsedMs,
      evidence: sha256({ conditions, caseId, arm, stateId: obs.stateId, target: obs.target,
        rounds: obs.rounds, publications: obs.publications, prompts: obs.prompts, score }),
      ...deliveryOutcome(score),
    });
  }

  const comparison = compareEvolverTrials({
    baseline: { model, version: before }, candidate: { model, version: after },
    variable, conditions, objective: "quality", repetitions: 1, minGroups: 2,
    cases: cases.map(caseId => ({ caseId, source: "synthetic", split: "regression", groups: [review.sourceDigest] })),
  }, trials);
  return { outcome: comparison.outcome, passed, total: observations.length, failures, calls };
}
