import { createHash } from "node:crypto";
import { isCandidatePermitExecutor } from "@kulo/recovery";
import { trialSchedule } from "./trial-schedule.mjs";

const HASH_RE = /^[0-9a-f]{64}$/, TRIAL_ID_RE = /^[a-zA-Z0-9_.:-]{1,160}$/, CONTROL_RE = /[\x00-\x1f\x7f]/;
const PLAN_KEYS = new Set(["trialId", "decisionId", "ownerId", "sessionId", "roundId", "recoveryEpoch",
  "expiresAt", "sourceHash", "parentHash", "candidateHash", "judgeHash", "isolationHash", "cases"]);
const OPTS_KEYS = new Set(["plan", "executor", "current", "execute", "signal", "waitForCapacity"]);
const hash = (...fields) => createHash("sha256").update(JSON.stringify(fields)).digest("hex");
const POLICY_HASH = hash("engineering-trial-policy", {
  schema: "kulo-engineering-trial-v3", purpose: "trial",
  approval: { authority: "external-only", singleUse: true, retry: false, failClosed: true,
    partialResults: false, modelFields: false, revalidate: ["after-capacity", "before-step", "before-commit"] },
  runtime: { fsIo: false, cases: "ordered-selection", alternateBy: "position" },
});
const POLICY_VERSION = "engineering-trial-v3:" + POLICY_HASH;
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const isPlain = (v) => v !== null && typeof v === "object" && !Array.isArray(v) &&
  (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const validId = (v) => typeof v === "string" && v.length > 0 && v.length <= 512 && v.trim() === v && !CONTROL_RE.test(v);
const outcome = (status, receipt, observations) => Object.freeze({ status,
  ...(receipt && typeof receipt === "object" ? { receipt: Object.freeze({ ...receipt }) } : {}), ...(observations ? { observations } : {}) });

function snapshotPlan(plan) {
  if (!isPlain(plan)) fail("invalid_trial", "缺少有效的工程试验计划。");
  const keys = Object.keys(plan);
  if (Object.getOwnPropertySymbols(plan).length !== 0 || keys.length !== PLAN_KEYS.size || !keys.every((k) => PLAN_KEYS.has(k)))
    fail("invalid_trial", "工程试验计划包含未允许或缺失字段。");
  const { trialId, decisionId, ownerId, sessionId, roundId, recoveryEpoch, expiresAt,
    sourceHash, parentHash, candidateHash, judgeHash, isolationHash, cases: rawCases } = plan;
  if (typeof trialId !== "string" || !TRIAL_ID_RE.test(trialId)) fail("invalid_trial", "缺少有效的试验编号。");
  if (![decisionId, ownerId, sessionId, roundId, recoveryEpoch].every(validId) ||
      !Number.isSafeInteger(expiresAt) || expiresAt < 1) fail("invalid_permit", "许可范围不完整。");
  const hashes = [sourceHash, parentHash, candidateHash, judgeHash, isolationHash];
  if (parentHash === candidateHash || !hashes.every((h) => typeof h === "string" && HASH_RE.test(h))) fail("invalid_hash", "试验哈希摘要无效。");
  const schedule = trialSchedule(rawCases);
  const order = schedule.map(({ caseId, arm }) => [caseId, arm]);
  const scope = Object.freeze({
    decisionId, purpose: /** @type {"trial"} */ ("trial"), ownerId, sessionId, roundId, expiresAt, recoveryEpoch, policyVersion: POLICY_VERSION,
    contentHash: hash("engineering-trial-content", parentHash, candidateHash, judgeHash, order, POLICY_HASH),
    audienceHash: hash("engineering-trial-audience", ownerId, sessionId, roundId),
    targetHash: hash("engineering-trial-target", trialId, isolationHash, judgeHash, order, POLICY_HASH),
    sourceHash,
  });
  const key = JSON.stringify([trialId, decisionId, ownerId, sessionId, roundId, recoveryEpoch, expiresAt, ...hashes, order]);
  return Object.freeze({ schedule, scope, key });
}

const matchesPinned = (pinned, candidate) => { try { return pinned.key === snapshotPlan(candidate).key; } catch { return false; } };

export const previewEngineeringTrial = (plan) => snapshotPlan(plan).scope;

// A worker that never acknowledged completion may already have done the work.
export class TrialReceiptMissing extends Error {}

// Only read-only checks can be abandoned on cancellation. The actual child
// process must finish cleanup before its controller can release the volume.
async function checkWhileActive(signal, read) {
  signal.throwIfAborted();
  const stopped = Promise.withResolvers();
  const cancel = () => stopped.reject(signal.reason);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return await Promise.race([stopped.promise, Promise.resolve().then(() => {
      signal.throwIfAborted();
      return read(signal);
    })]);
  } finally { signal.removeEventListener("abort", cancel); }
}

export async function runEngineeringTrial(opts) {
  if (!isPlain(opts) || Object.getOwnPropertySymbols(opts).length !== 0 || !Object.keys(opts).every((k) => OPTS_KEYS.has(k)))
    return outcome("denied");
  const { plan, executor, current, execute, waitForCapacity, signal: externalSignal } = opts;
  if (!isCandidatePermitExecutor(executor) || typeof current !== "function" || typeof execute !== "function" ||
      (waitForCapacity !== undefined && typeof waitForCapacity !== "function") ||
      (externalSignal !== undefined && !(externalSignal instanceof AbortSignal))) return outcome("denied");
  let pinned, claim;
  try { pinned = snapshotPlan(plan); claim = executor.claim(pinned.scope); } catch { return outcome("denied"); }
  if (!claim || typeof claim !== "object" || claim.granted !== true) return outcome("denied", claim?.receipt);
  if (!(claim.signal instanceof AbortSignal) || typeof claim.finish !== "function") {
    if (typeof claim.finish === "function") claim.finish("not_started");
    return outcome("denied", claim.receipt);
  }
  const expiry = new AbortController();
  let timer, started = false, settled = false;
  const armExpiry = () => { const left = pinned.scope.expiresAt - Date.now();
    if (left <= 0) expiry.abort(); else (timer = setTimeout(armExpiry, Math.min(left, 0x7fffffff))).unref?.(); };
  armExpiry();
  const signal = AbortSignal.any(externalSignal ? [externalSignal, claim.signal, expiry.signal] : [claim.signal, expiry.signal]);
  const finish = (res) => ((settled = true), claim.finish(res));
  const cancelled = () => signal.aborted || Date.now() >= pinned.scope.expiresAt ||
    (() => { try { return executor.inspect(pinned.scope)?.status !== "running"; } catch { return true; } })();
  const conclude = (status, res) => { const r = finish(res);
    return r?.status === "revoked" || r?.status === "expired" ? outcome("cancelled", r) : outcome(status, r); };
  const stop = (status) => conclude(status, started ? "unknown" : "not_started");
  const revalidate = async (beforeStep = false) => {
    if (cancelled()) return false;
    try {
      if (beforeStep && waitForCapacity) await checkWhileActive(signal, waitForCapacity);
      return matchesPinned(pinned, await checkWhileActive(signal, current)) && !cancelled();
    }
    catch { return false; }
  };
  try {
    const observations = [];
    for (const { caseId, arm } of pinned.schedule) {
      if (!(await revalidate(true))) return stop(cancelled() ? "cancelled" : "denied");
      started = true;
      let observation;
      // The bounded executor owns its children. On cancellation wait for
      // termination and cleanup before the controller can detach the volume.
      try { observation = await execute(Object.freeze({ arm, caseId, signal })); }
      catch (error) {
        if (cancelled()) return stop("cancelled");
        return error instanceof TrialReceiptMissing ? stop("interrupted") : conclude("failed", "failed");
      }
      if (cancelled()) return stop("cancelled");
      observations.push(Object.freeze({ caseId, arm, observation }));
    }
    if (!(await revalidate())) return stop(cancelled() ? "cancelled" : "denied");
    const receipt = finish("succeeded");
    return receipt?.status === "succeeded" ? outcome("completed", receipt, Object.freeze(observations)) : outcome("cancelled", receipt);
  } catch {
    const kind = cancelled() ? "cancelled" : "failed";
    return settled ? outcome(kind) : stop(kind);
  } finally { if (timer) clearTimeout(timer); }
}
