import { isAbsolute, parse, resolve } from "node:path";
import type { RecoveryReleaseIdentity } from "@kulo/protocol";
import { isVerifiedCandidateHealth, runCandidateHealth, type CandidateHealthResult } from "./candidate-health.js";
import {
  trustedExecutor, type CandidatePermitExecutor, type CandidatePermitOutcome,
  type CandidatePermitReceipt, type CandidatePermitScope,
} from "./candidate-permits.js";
import { MAC_HEALTH_POLICY, runMacHealthProbe } from "./mac-health-probe.js";
import { fail, HASH_RE, sha256, validateReleaseIdentity } from "./manifest.js";

export type HealthTrialPlan = {
  trialId: string; decisionId: string; ownerId: string; sessionId: string; roundId: string;
  recoveryEpoch: string; expiresAt: number; root: string; identity: RecoveryReleaseIdentity;
};
export interface HealthTrialOptions {
  plan: HealthTrialPlan; executor: CandidatePermitExecutor;
  current: () => HealthTrialPlan | undefined | Promise<HealthTrialPlan | undefined>; signal?: AbortSignal;
}
export interface HealthTrialResult {
  readonly status: "completed" | "denied" | "cancelled" | "unavailable" | "failed";
  readonly report?: CandidateHealthResult; readonly receipt?: CandidatePermitReceipt;
}

const TRIAL_ID_RE = /^[a-zA-Z0-9_.:-]{1,160}$/, CONTROL_RE = /[\x00-\x1f\x7f]/;
const validId = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= 512 && v.trim() === v && !CONTROL_RE.test(v);
const hash = (...fields: readonly unknown[]) => sha256(JSON.stringify(fields));

function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (!value || typeof value !== "object") return JSON.stringify(value);
  const obj = value as Record<string, unknown>;
  return "{" + Object.keys(obj).filter(k => obj[k] !== undefined).sort()
    .map(k => `${JSON.stringify(k)}:${canonical(obj[k])}`).join(",") + "}";
}

function normalizeRoot(raw: unknown): string {
  if (typeof raw !== "string" || !raw || raw.length > 4096 || CONTROL_RE.test(raw) || !isAbsolute(raw)) fail("invalid_trial", "缺少有效的候选版本目录。");
  const normalized = resolve(raw);
  return normalized === parse(normalized).root ? fail("invalid_trial", "候选版本目录无效。") : normalized;
}

function snapshotPlan(plan: HealthTrialPlan) {
  if (!plan || typeof plan !== "object") fail("invalid_trial", "缺少有效的健康试验计划。");
  const { trialId, decisionId, ownerId, sessionId, roundId, recoveryEpoch, expiresAt, root: rawRoot, identity: rawIdentity } = plan;
  if (typeof trialId !== "string" || !TRIAL_ID_RE.test(trialId)) fail("invalid_trial", "缺少有效的试验编号。");
  if (![decisionId, ownerId, sessionId, roundId, recoveryEpoch].every(validId) ||
      !Number.isSafeInteger(expiresAt) || expiresAt < 1) fail("invalid_permit", "许可范围不完整。");
  if (!HASH_RE.test(MAC_HEALTH_POLICY)) fail("invalid_policy", "试验隔离策略无效。");
  const root = normalizeRoot(rawRoot), validated = validateReleaseIdentity(rawIdentity);
  const identity: RecoveryReleaseIdentity = {
    ...validated, checks: [...validated.checks], entryFiles: validated.entryFiles.map(e => ({ ...e })),
  };
  const canonicalIdentity = canonical(identity);
  const policyDigest = MAC_HEALTH_POLICY;
  const scope: CandidatePermitScope = Object.freeze({
    decisionId, purpose: "trial", ownerId, sessionId, roundId, expiresAt, recoveryEpoch,
    policyVersion: "health-trial-v1:" + policyDigest,
    contentHash: hash("health-trial-content", canonicalIdentity),
    audienceHash: hash("health-trial-audience", ownerId, sessionId, roundId),
    targetHash: hash("health-trial-target", trialId, root, identity.id, identity.inventoryHash, policyDigest),
    sourceHash: hash("health-trial-source", root, identity.id, identity.artifactHash, identity.inventoryHash,
      identity.runtimeEntry, identity.webDir),
  });
  return { trialId, root, identity, canonicalIdentity, scope };
}

type PlanSnapshot = ReturnType<typeof snapshotPlan>;
function matchesPinned(pinned: PlanSnapshot, candidate: HealthTrialPlan | undefined): boolean {
  if (!candidate) return false;
  try {
    const latest = snapshotPlan(candidate);
    return pinned.trialId === latest.trialId && pinned.root === latest.root &&
      pinned.canonicalIdentity === latest.canonicalIdentity &&
      (Object.keys(pinned.scope) as (keyof CandidatePermitScope)[]).every(k => pinned.scope[k] === latest.scope[k]);
  } catch { return false; }
}
const outcomeResult = (
  status: HealthTrialResult["status"], receipt?: CandidatePermitReceipt, report?: CandidateHealthResult,
): HealthTrialResult => Object.freeze({
  status, ...(report ? { report } : {}), ...(receipt ? { receipt: Object.freeze({ ...receipt }) } : {}),
});

/** Read-only. Derives the single-use trial permit scope bound to the pinned release plan. */
export const previewHealthTrial = (plan: HealthTrialPlan): CandidatePermitScope => snapshotPlan(plan).scope;

/**
 * Trusted health-trial controller. Claims one trial-only permit, revalidates the live plan
 * right before child dispatch and before committing, and never loads candidate code or activates.
 */
export async function runApprovedHealthTrial(opts: HealthTrialOptions): Promise<HealthTrialResult> {
  if (!opts || typeof opts !== "object") return outcomeResult("denied");
  const { plan, executor, current, signal: externalSignal } = opts;
  if (!executor || typeof executor !== "object" || !trustedExecutor(executor) || typeof current !== "function" ||
      (externalSignal !== undefined && !(externalSignal instanceof AbortSignal))) return outcomeResult("denied");
  let pinned: PlanSnapshot, claim: ReturnType<CandidatePermitExecutor["claim"]>;
  try { pinned = snapshotPlan(plan); claim = executor.claim(pinned.scope); } catch { return outcomeResult("denied"); }
  if (!claim.granted) return outcomeResult("denied", claim.receipt);

  const signal = externalSignal ? AbortSignal.any([externalSignal, claim.signal]) : claim.signal;
  let dispatchRequested = false, dispatched = false, observed = false;
  let probeInvoked = false, probeDone = false, preProbeDenied = false, settled = false;

  const finish = (outcome: CandidatePermitOutcome) => { settled = true; return claim.finish(outcome); };
  const cancelled = () => {
    if (signal.aborted) return true;
    try { return executor.inspect(pinned.scope).status !== "running"; } catch { return true; }
  };
  const conclude = (status: HealthTrialResult["status"], outcome: CandidatePermitOutcome, report?: CandidateHealthResult) => {
    const receipt = finish(outcome);
    return receipt.status === "revoked" || receipt.status === "expired"
      ? outcomeResult("cancelled", receipt) : outcomeResult(status, receipt, report);
  };
  const stop = (status: HealthTrialResult["status"]) => conclude(status, dispatched || observed ? "unknown" : "not_started");
  const revalidate = async () => {
    if (cancelled()) return false;
    try { const latest = await current(); return !cancelled() && matchesPinned(pinned, latest); }
    catch { return false; }
  };

  try {
    if (!await revalidate()) return stop(cancelled() ? "cancelled" : "denied");
    const report = await runCandidateHealth({
      trialId: pinned.trialId, root: pinned.root, identity: pinned.identity, signal,
      probe: async (challenge) => {
        if (probeInvoked) fail("duplicate_dispatch", "禁止重复派发健康试验。");
        probeInvoked = true;
        if (cancelled()) fail("trial_cancelled", "健康试验已取消。");
        try {
          const observation = await runMacHealthProbe({
            root: pinned.root, challenge, signal,
            // Re-read current() immediately after OS restrictions are confirmed, right before dispatch.
            beforeDispatch: async () => {
              if (dispatchRequested || probeDone || preProbeDenied || cancelled()) return false;
              dispatchRequested = true;
              if (!await revalidate()) { if (!cancelled()) preProbeDenied = true; return false; }
              if (probeDone || preProbeDenied || cancelled()) return false;
              dispatched = true;
              return true;
            },
          });
          if (observation === undefined) fail("probe_unavailable", "隔离试验环境不可用。");
          observed = true;
          if (!dispatched) { preProbeDenied = true; fail("missing_dispatch_gate", "缺少派发前确认。"); }
          return observation;
        } finally { probeDone = true; }
      },
    });

    if (cancelled() || preProbeDenied || !await revalidate()) return stop(cancelled() ? "cancelled" : "denied");
    if (report.status === "failed") return conclude("failed", "failed", report);
    if (report.status === "inconclusive") {
      return report.reason === "user_abort"
        ? stop("cancelled") : conclude("unavailable", dispatched || observed ? "unknown" : "not_started", report);
    }
    if (!dispatched || !isVerifiedCandidateHealth(report, pinned)) return stop("denied");
    const receipt = finish("succeeded");
    return receipt.status === "succeeded" ? outcomeResult("completed", receipt, report) : outcomeResult("cancelled", receipt);
  } catch {
    const kind = signal.aborted ? "cancelled" : "failed";
    if (!settled) try { return stop(kind); } catch { /* Fall back without receipt if ledger I/O fails. */ }
    return outcomeResult(kind);
  }
}
