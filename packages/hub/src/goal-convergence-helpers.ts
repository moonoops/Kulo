import { createHash } from "node:crypto";
import path from "node:path";
import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import { defineDoc, UserEntry, type ConversationId, type EntryId, type Harness, type JsonObject, type Tx } from "@earendil-works/pi-durable";
import type * as P from "@kulo/protocol";
import type { ChatAttachment, IdentitySaved, VerificationReceipt } from "@kulo/protocol";
import { ActionConfirmationsDoc, effectiveConfirmationEffect, type PendingActionConfirmation } from "./action-confirmations.js";
import type { AssistantLedger } from "./assistant-ledger.js";
import { AssistantDoc, isAssistantAppActive, isHealthAppId, type AssistantDurableState } from "./assistant-state.js";
import { canonicalFingerprint } from "./capability-helpers.js";
import { KuloHttpError } from "./core/errors.js";
import { readJsonFile, writeJsonFileAtomic } from "./core/json-store.js";
import { compact, isRecord } from "./core/validation.js";
import { DeliveryReceiptDoc, deliveryReceiptKey } from "./delivery-receipts.js";
import { findMatchingForgottenTerm, PersonalityDoc } from "./personality.js";
import { forgottenForScope, type PersonalityState } from "./personality-doc.js";
import { computeWorkTargetAuthEpoch, extractUserEntryPlainText, isAutomaticScheduleTurnEntry, scheduleAuthorityDenied } from "./schedule-authority.js";
import { KuloStateDoc, type KuloDurableState } from "./state.js";
import { KuloUserEntry } from "./ui-cards.js";
import type { KuloUploadStore } from "./uploads.js";
import { canAgentFollowOrControlTicketInDocs, cloneContinuity as clone, ensureWorkContinuityState, extractReferencedTicketIds, normalizeContinuityTicketId, reqContinuityText, WorkContinuityDoc, type CheckBackRecord, type GoalRecord, type WorkContinuityDurableState } from "./work-continuity-doc.js";
import { directMemberOfTopic, ensureWorkHandoffState, isSelfOwnerTransferredGrant, isWorkGrantLiveInDocs, lookupGrantAlias, WorkHandoffDoc, type PendingOwnerWakeRecord, type WorkHandoffDurableState } from "./work-handoff.js";
import { computeDeliverableRevision, evaluateWorkVerification, formatBoundEvidenceRef, isReservedBuiltinCriterionId, isVerificationAcceptedForCurrentTicket, verifyCustomCriterionEvidence, type RequiredVerificationCriterionInput, type VerificationContentSourceKind } from "./work-verification.js";

export const CONTINUITY_HIGHWATER_FILENAME = "continuity-highwater.json" as const;
export const CONTINUITY_DIGEST_VERSION = 2 as const;
export const BACKUP_RESTORE_PAUSE_REASON = "检测到旧备份恢复，已冻结历史自动任务，请重新确认授权" as const;
export const MAX_STEP_AUTO_RETRIES = 1, NO_PROGRESS_CIRCUIT_BREAKER_THRESHOLD = 2;

export type DispatchPhase = "not_sent" | "dispatch_started";
export type GoalWaveStepStatus = "pending" | "in_flight" | "rework_pending" | "reconcile_required" | "accepted" | "failed" | "blocked" | "paused";
export type GoalWaveStatus = "pending" | "running" | "paused" | "blocked" | "completed";
export type GoalWavePlanStatus = "active" | "paused" | "blocked" | "completed" | "cancelled";
export type CircuitBreakerTriggerKind = "consecutive_no_progress" | "chain_retry_exhausted" | "auth_expired" | "unknown_external_effect";
export type ExternalEffectLedgerStatus = "in_flight" | "reconcile_required" | "applied" | "not_applied";
export type WaveStepAttemptOutcome = "in_flight" | "accepted" | "rework" | "failed" | "circuit_broken" | "reconcile_required" | "interrupted_reset" | "not_sent_reset" | "stale_generation" | "backup_frozen_reset";

export interface WaveStepAttemptRecord { attemptNumber: number; generation: number; reservationId: string; activeSource: string; dispatchPhase?: DispatchPhase; reservedAt: number; settledAt?: number; outcome: WaveStepAttemptOutcome }
export interface InFlightWaveStep {
  reservationId: string; reservedGeneration: number; reservedAuthEpoch: string; reservedBreakerEpoch?: number;
  reservedPlanRevision?: number; activeSource: string; attemptNumber: number; externalEffectKey?: string;
  expectedEffectKind?: string; expectedCanonicalTarget?: string; expectedOperationDigest?: string;
  dispatchPhase?: DispatchPhase; effectVerified?: boolean; reservedAt: number;
}
export interface GoalWaveStep {
  id: string; title: string; required: boolean; primarySource: string; authorizedFallbackSources: string[]; activeSource: string; triedSources: string[];
  ticketId?: string; ticketRunEpoch?: number; evidenceIds?: string[]; assetIds?: string[]; acceptanceText?: string; requiredCriteriaIds: string[];
  externalEffectKey?: string; expectedEffectKind?: string; expectedCanonicalTarget?: string; expectedOperationDigest?: string;
  status: GoalWaveStepStatus; attemptCount: number; reworkCount: number; recoveryCount: number;
  attemptHistory?: WaveStepAttemptRecord[]; inFlight?: InFlightWaveStep; latestReceipt?: VerificationReceipt;
  deliverableRevision?: string; assetId?: string; checkpointSummary?: string; verifiedEvidenceRefs: string[]; lastError?: string;
}
export interface GoalWave { id: string; index: number; title: string; dependsOn: string[]; status: GoalWaveStatus; waveSteps: GoalWaveStep[] }
export interface GoalCircuitBreakerState {
  triggered: true; triggerKind: CircuitBreakerTriggerKind; reason: string; waveId: string; stepId: string;
  missingPrerequisite: string; consecutiveNoProgress: number; triggeredAt: number; notifiedOnce: true; blockedDeliveryKey: string;
}
export interface GoalProgressSnapshot { passedRequiredCriteria: string[]; verifiedEvidenceKeys: string[]; verifiedDeliverableFingerprints: string[]; activeBlockers: string[] }
export interface GoalWavePlan {
  goalId: string; planRevision: number; breakerEpoch?: number; authorizedSources: string[]; pinnedTicketRunEpochs?: Record<string, number>;
  activeReservations?: Record<string, InFlightWaveStep>;
  backupFrozen?: boolean; currentWaveIndex: number; waves: GoalWave[]; status: GoalWavePlanStatus; pauseReason?: string;
  circuitBreakerReason?: string; circuitBreaker?: GoalCircuitBreakerState; progressSnapshot: GoalProgressSnapshot;
  reconfirmedByEntryId?: number; createdAt: number; updatedAt: number;
}
export interface ExternalEffectLedgerRecord {
  externalEffectKey: string; goalId: string; goalGeneration?: number; goalAuthEpoch?: string; planRevision: number; waveId: string; stepId: string;
  reservationId: string; reservedGeneration: number; reservedAuthEpoch: string; activeSource?: string; source: string;
  expectedEffectKind?: string; expectedCanonicalTarget?: string; expectedOperationDigest?: string;
  ticketId?: string; ticketRunEpoch?: number; topicId?: string; conversationId?: number; dispatchPhase?: DispatchPhase;
  status: ExternalEffectLedgerStatus; verifiedSummary?: string; verifiedAssetId?: string; lastReason?: string; createdAt: number; updatedAt: number;
}
export interface ReservedGoalWaveStep {
  goalId: string; waveId: string; stepId: string; planRevision: number; authorizedSources: string[]; authorizedFallbackSources: string[];
  requiredCriteriaIds: string[]; acceptanceText?: string; stepEvidenceIds?: string[]; stepAssetIds?: string[];
  stepTicketId?: string; goalTicketId?: string; reservation: InFlightWaveStep;
}
export interface StepRunnerOutput {
  state?: "ready" | "failed" | "blocked"; summary: string; deliverable?: string; sourceUnavailable?: boolean; requestedFallbackSource?: string;
  effectVerified?: boolean; pendingEffects?: readonly string[];
  criteria?: ReadonlyArray<{ id: string; result: P.VerificationCriterionStatus; evidenceIds?: readonly string[]; evidenceRefs?: readonly string[]; gap?: string }>;
}
export interface ExecutedGoalWaveStep {
  reserved: ReservedGoalWaveStep; usedSource: string; triedSources: string[]; state: "ready" | "failed" | "blocked";
  checkpointSummary: string; deliverableText?: string; assetId?: string; effectVerified?: boolean; effectAttempted?: boolean; preRunnerAbort?: boolean; authExpired?: boolean;
  pendingEffects: string[]; delegationInjectionIgnored: boolean; criteria: Array<RequiredVerificationCriterionInput & { rawEvidenceIds?: string[] }>;
  logicalEvidenceKeys: string[]; error?: string;
}
export interface RelationshipFactInput { id?: string; text: string; epistemic: "confirmed" | "inferred"; sourceKind?: VerificationContentSourceKind; privateHealth?: boolean }
export interface RelationshipEvolutionProposal {
  id: string; conversationId: number; topicId: string; status: "pending_confirmation" | "applying" | "applied" | "rejected";
  proposedByEntryId: number; minConfirmEntryId: number; expectedSha256: string | null; expectedRelationshipSha256: string | null; directoryRevision: number;
  baseContent: string; proposedContent: string; targetSha256?: string; renderedTargetContent?: string; applyingByEntryId?: number; lastSavedReceipt?: IdentitySaved;
  unifiedDiff: string; summary: string; confirmedFactRefs: string[]; payloadHash: string;
  confirmToken?: string; confirmedByEntryId?: number; appliedAt?: number; createdAt: number; updatedAt: number;
}
export interface ContinuityHighwaterBeacon { maxEpoch: number; lastStateDigest: string; digestVersion?: number; updatedAt?: number }
export interface ConsumedGoalReconfirmRecord { goalId?: string; goalIds: string[]; allowBatchAll: boolean; freezeEpoch?: number; restoredGeneration?: number }
export interface GoalConvergenceDurableState {
  revision: number; committedEpoch: number; backupFrozen?: boolean; backupFreezeReason?: string; unverifiedReplica?: boolean; lastFrozenReplicaToken?: string;
  frozenAfterEntryIdByConv?: Record<string, number>; reconfirmedGoalIds?: Record<string, number>;
  frozenPendingWakes?: Record<string, PendingOwnerWakeRecord & { backupFrozen?: boolean }>;
  consumedGoalReconfirmEntries?: Record<string, ConsumedGoalReconfirmRecord>;
  consumedConfirmEntryIds?: Record<string, string>;
  consumedRelationshipConfirmEntries?: Record<string, string>;
  plans: Record<string, GoalWavePlan>; externalEffects: Record<string, ExternalEffectLedgerRecord>;
  relationshipProposals: Record<string, RelationshipEvolutionProposal>;
}
export type ExternalEffectVerificationOutcome =
  | { status: "applied"; summary?: string; deliverable?: string; assetId?: string; criteria?: ReadonlyArray<{ id: string; result: P.VerificationCriterionStatus; evidenceIds?: readonly string[]; evidenceRefs?: readonly string[]; gap?: string }> }
  | { status: "not_applied" }
  | { status: "unknown"; reason?: string };

export type FreezableGoalRecord = GoalRecord & {
  backupFrozen?: boolean; frozenAfterEntryId?: number; frozenAtGeneration?: number;
  frozenReason?: string; frozenHighwaterEpoch?: number; reconfirmedByEntryId?: number;
};
export type FreezableCheckBackRecord = CheckBackRecord & { backupFrozen?: boolean; frozenAfterEntryId?: number };
export type FreezableWorkContinuityState = WorkContinuityDurableState & { backupRestoreFrozen?: boolean; mutationEpoch?: number };

export const GoalConvergenceDoc = defineDoc<GoalConvergenceDurableState & JsonObject>({
  kind: "kulo.goal_convergence", version: 1, scope: "session", checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 16,
  initial: () => ({ revision: 0, committedEpoch: 0, plans: {}, externalEffects: {}, relationshipProposals: {} }) as unknown as GoalConvergenceDurableState & JsonObject,
});

export const sha256Hex = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
export const mkStepAttachment = (assetId: string, stepId: string, size = 1): ChatAttachment =>
  ({ id: assetId, name: `${stepId}.md`, mimeType: "text/markdown", size, kind: "file", url: `/api/uploads/${assetId}` });

export const REJECT_CONFIRM_RE = /^(?:拒绝|不同意|不确认|取消|不要|别改|算了|暂不|no\b|reject\b|cancel\b|decline\b)/iu;
export const NON_EFFECT_DELIVERY_ACTIONS = new Set([
  "chat.send", "chat.abort", "chat.retry",
  "assistant.event", "assistant.item_action", "assistant.dismiss", "assistant.snooze", "assistant.acknowledge",
  "ui.card_submit", "ui.action", "proactive.notification",
  "ticket.steer", "ticket.retry", "ticket.stop", "ticket.close", "ticket.resume_override",
  "schedule.stop", "schedule.delete",
]);
const CONNECTOR_QUALIFIER_RE = /^(?:lark|spark|spark-mail|home-assistant|ha|apple-health|github|slack|docs|env|device)(?::|$)/i;
export const normConnectorFamily = (raw: string | undefined): string => {
  const low = raw?.trim().toLowerCase() ?? "";
  return low === "spark-mail" ? "spark" : low === "ha" ? "home-assistant" : low;
};

export function parseContinuityTicketRef(raw: string | undefined): { ticketId: string; declaredRunEpoch?: number } | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const body = trimmed.replace(/^ticket:/i, "").trim();
  if (!body) return null;
  if (!body.includes(":")) return { ticketId: body };
  const m = /^([^:]+):e([1-9]\d*)$/i.exec(body);
  return m ? { ticketId: m[1]!.trim(), declaredRunEpoch: Number(m[2]) } : null;
}

export function isTicketBoundToAnotherStepInPlan(
  plan: Readonly<GoalWavePlan> | undefined, ticketId: string, currentStepId?: string, currentWaveId?: string,
): boolean {
  if (!plan || !ticketId) return false;
  return plan.waves.some((w) => w.waveSteps.some((s) => {
    const isSameStep = currentWaveId !== undefined ? (w.id === currentWaveId && s.id === currentStepId) : s.id === currentStepId;
    return !isSameStep && (parseContinuityTicketRef(s.ticketId)?.ticketId ?? normalizeContinuityTicketId(s.ticketId)) === ticketId;
  }));
}

export function isTicketCompatibleWithStepSource(
  tk: Readonly<P.TicketRecord>, stepSource: string | undefined, goal: Readonly<GoalRecord>,
  plan?: Readonly<GoalWavePlan>, currentStepId?: string, currentWaveId?: string,
): boolean {
  if (isTicketBoundToAnotherStepInPlan(plan, tk.id, currentStepId, currentWaveId)) return false;
  if (tk.projectId && goal.projectId && tk.projectId !== goal.projectId) return false;
  const srcLow = stepSource?.trim().toLowerCase() ?? "";
  if (!srcLow) return true;
  const [rawFam, ...restParts] = srcLow.split(":");
  const stepFam = normConnectorFamily(rawFam), stepAcct = restParts.join(":").trim() || undefined;
  const knownPlanAccounts = new Set<string>();
  for (const asrc of plan?.authorizedSources ?? []) {
    const idx = asrc.indexOf(":");
    if (idx > 0 && idx < asrc.length - 1) knownPlanAccounts.add(asrc.slice(idx + 1).trim().toLowerCase());
  }
  const matchesQualifier = (rawVal: string, forceAccountField: boolean): boolean | undefined => {
    const trimmed = rawVal.trim();
    if (!trimmed || trimmed.toLowerCase() === "local") return undefined;
    const hasAcctPrefix = /^(?:account|profile|acct):/i.test(trimmed);
    const body = trimmed.replace(/^(?:account|profile|acct):/i, "").trim().toLowerCase();
    if (!body) return undefined;
    if (CONNECTOR_QUALIFIER_RE.test(body)) {
      const [qf, ...qr] = body.split(":"), qAcct = qr.join(":").trim();
      if (normConnectorFamily(qf) !== stepFam) return false;
      if (stepAcct) return qAcct === stepAcct || qAcct.startsWith(`${stepAcct}:`);
      return !qAcct || !knownPlanAccounts.has(qAcct) || Boolean(plan?.authorizedSources.includes(`${qf}:${qAcct}`));
    }
    if (forceAccountField || hasAcctPrefix || knownPlanAccounts.has(body)) {
      if (stepAcct) return body === stepAcct || body.startsWith(`${stepAcct}:`);
      const belongsToOtherFam = (plan?.authorizedSources ?? []).some((a) => {
        const [af, ...ar] = a.toLowerCase().split(":");
        return ar.join(":") === body && normConnectorFamily(af) !== stepFam;
      });
      return !belongsToOtherFam;
    }
    return undefined;
  };
  const extTk = tk as Readonly<P.TicketRecord & { sourceApp?: string; accountRef?: string }>;
  const singleChecks = [
    [tk.delegation?.executor?.accountRef, true],
    [extTk.accountRef, true],
    [extTk.sourceApp, true],
    [tk.scope, false],
    [tk.delegation?.executor?.bindingKey, false],
  ] as const;
  for (const [val, isAcct] of singleChecks) {
    if (!val?.trim()) continue;
    const verdict = matchesQualifier(val, isAcct);
    if (verdict === false) return false;
  }
  const connVerdicts = (tk.connectionIds ?? []).map((c) => matchesQualifier(c, false)).filter((v): v is boolean => v !== undefined);
  if (connVerdicts.length > 0 && !connVerdicts.some(Boolean)) return false;
  return true;
}

export function ensureGoalConvergenceState(doc: GoalConvergenceDurableState): void {
  if (typeof doc.revision !== "number" || !Number.isFinite(doc.revision) || doc.revision < 0) doc.revision = 0;
  if (typeof doc.committedEpoch !== "number" || !Number.isFinite(doc.committedEpoch) || doc.committedEpoch < 0) doc.committedEpoch = 0;
  if (!isRecord(doc.plans)) doc.plans = {};
  if (!isRecord(doc.externalEffects)) doc.externalEffects = {};
  if (!isRecord(doc.relationshipProposals)) doc.relationshipProposals = {};
}

export function locateWaveAndStep(plan: GoalWavePlan, waveId: string, stepId: string): { wave: GoalWave; step: GoalWaveStep } {
  const wave = plan.waves.find((w) => w.id === waveId), step = wave?.waveSteps.find((s) => s.id === stepId);
  if (!wave || !step) throw new KuloHttpError(404, "wave_step_not_found", `未找到目标波次步骤 ${waveId}/${stepId}。`);
  return { wave, step };
}
export function assertWavePrerequisitesCompleted(plan: Readonly<GoalWavePlan>, wave: Readonly<GoalWave>): void {
  for (const depId of wave.dependsOn) {
    if (plan.waves.find((w) => w.id === depId)?.status !== "completed") {
      throw new KuloHttpError(409, "wave_prerequisite_incomplete", `前置波次 ${depId} 尚未全部满足屏障条件，禁止提前推进下一波次。`);
    }
  }
}
export function markAttemptHistoryOutcome(step: GoalWaveStep, reservationId: string | undefined, outcome: WaveStepAttemptOutcome, now: number): void {
  if (!Array.isArray(step.attemptHistory)) step.attemptHistory = [];
  const entry = reservationId
    ? [...step.attemptHistory].reverse().find((h) => h.reservationId === reservationId)
    : [...step.attemptHistory].reverse().find((h) => h.outcome === "in_flight");
  if (entry) { entry.outcome = outcome; entry.settledAt = now; }
}
export const computePersistedRecoveryCount = (step: Readonly<GoalWaveStep>, goalGeneration: number): number =>
  (step.attemptHistory ?? []).filter((h) => h.generation === goalGeneration && h.outcome === "interrupted_reset").length;

export function evaluateWaveBarrier(plan: GoalWavePlan, wave: GoalWave): { waveCompleted: boolean; goalCompleted: boolean } {
  if (!wave.waveSteps.every((s) => !s.required ? (s.status === "accepted" || s.status === "failed") : (s.status === "accepted" && s.latestReceipt?.verdict === "accepted"))) {
    return { waveCompleted: false, goalCompleted: false };
  }
  wave.status = "completed";
  const nextIdx = plan.waves.findIndex((w) => w.status !== "completed");
  plan.currentWaveIndex = nextIdx >= 0 ? nextIdx : plan.waves.length - 1;
  if (nextIdx === -1) plan.status = "completed";
  return { waveCompleted: true, goalCompleted: nextIdx === -1 };
}

export function evaluateStepAcceptance(opts: {
  goal: Readonly<GoalRecord>; plan: Readonly<GoalWavePlan>; waveId: string; step: Readonly<GoalWaveStep>;
  attemptNumber: number; usedSource: string; state: "ready" | "failed" | "blocked"; summary: string; deliverable?: string; assetId?: string;
  explicitCriteria: ReadonlyArray<RequiredVerificationCriterionInput & { rawEvidenceIds?: readonly string[] }>;
  pendingEffects: readonly string[]; isEvidenceReadable?: (idOrRef: string) => boolean; readEvidenceText?: (assetId: string) => string | undefined;
  evidenceTextById?: ReadonlyMap<string, string>; evidenceTexts?: readonly string[]; now: number;
}): VerificationReceipt {
  const tid = `${opts.goal.id}:${opts.waveId}:${opts.step.id}`;
  const report: P.WorkerReportRecord = compact({
    state: opts.state, summary: opts.summary, deliverable: opts.deliverable,
    attachments: opts.assetId ? [mkStepAttachment(opts.assetId, opts.step.id, opts.deliverable?.length ?? 1)] : undefined, at: opts.now,
  });
  const dRev = computeDeliverableRevision({ id: tid, runEpoch: opts.attemptNumber, latestReport: report }, report);
  const sanitizedExplicit = opts.explicitCriteria.filter((c) => !isReservedBuiltinCriterionId(c.id));
  const explicitById = new Map(sanitizedExplicit.map((c) => [c.id, c]));
  const goalDescById = new Map((opts.goal.acceptanceCriteria ?? []).map((c) => [c.id, c.description]));
  const stepRefs = [...(opts.step.evidenceIds ?? []), ...(opts.step.assetIds ?? [])];
  const readableStepRefs = opts.isEvidenceReadable ? stepRefs.filter((r) => opts.isEvidenceReadable!(r)) : stepRefs;
  const resolveRefTexts = (ids: readonly string[]): string[] => {
    const out: string[] = [];
    for (const id of ids) {
      const txt = opts.evidenceTextById?.get(id) ?? opts.readEvidenceText?.(id);
      if (txt?.trim()) out.push(txt.trim());
    }
    return out;
  };
  const stepRefTexts = resolveRefTexts(readableStepRefs);
  const checkCritReadable = (c: RequiredVerificationCriterionInput & { rawEvidenceIds?: readonly string[] }): boolean => {
    if (!opts.isEvidenceReadable) return true;
    const rawIds = c.rawEvidenceIds ?? [], refs = c.evidenceRefs ?? [];
    if (c.result === "passed" && rawIds.length === 0 && refs.length === 0) return false;
    return rawIds.every((id) => opts.isEvidenceReadable!(id)) && refs.every((r) => opts.isEvidenceReadable!(r));
  };
  const checkCritContent = (cid: string, c?: RequiredVerificationCriterionInput & { rawEvidenceIds?: readonly string[] }) => {
    const backing = opts.evidenceTextById
      ? [
          ...resolveRefTexts(c?.rawEvidenceIds ?? []),
          ...stepRefTexts,
          ...(opts.assetId ? resolveRefTexts([opts.assetId]) : []),
          ...(opts.evidenceTexts ?? []),
        ]
      : [opts.summary, opts.deliverable ?? "", ...(opts.assetId ? [opts.readEvidenceText?.(opts.assetId) ?? ""] : []), ...stepRefTexts];
    return verifyCustomCriterionEvidence(cid, goalDescById.get(cid), backing, {
      stepTitle: opts.step.title, goalSummary: opts.goal.assistantDistillation, usedSource: opts.usedSource,
    });
  };
  let hasUnreadableCrit = false;
  const toCrit = (cid: string, found?: RequiredVerificationCriterionInput & { rawEvidenceIds?: readonly string[] }): RequiredVerificationCriterionInput => {
    if (isReservedBuiltinCriterionId(cid)) return { id: cid, trustLevel: "untrusted" };
    if (!found) {
      if (readableStepRefs.length > 0 && stepRefTexts.length > 0) {
        const rel = verifyCustomCriterionEvidence(cid, goalDescById.get(cid), stepRefTexts, {
          stepTitle: opts.step.title, goalSummary: opts.goal.assistantDistillation, usedSource: opts.usedSource,
        });
        if (rel.status === "passed") {
          const bound = readableStepRefs.map((r) => formatBoundEvidenceRef("criterion", tid, opts.attemptNumber, opts.plan.planRevision, dRev, r));
          return { id: cid, result: "passed", evidenceRefs: bound, trustLevel: "untrusted" };
        }
        return { id: cid, result: rel.status, evidenceRefs: [], trustLevel: "untrusted", gap: rel.gap };
      }
      return { id: cid, result: "unverifiable", evidenceRefs: [], trustLevel: "untrusted", gap: `缺少必需验收项 ${cid} 的结果与证据。` };
    }
    if (!checkCritReadable(found)) {
      hasUnreadableCrit = true;
      return { id: cid, result: "unverifiable", evidenceRefs: [], trustLevel: "untrusted", gap: `验收项 ${cid} 引用的证据不存在或不可读。` };
    }
    if (found.result === "passed") {
      const rel = checkCritContent(cid, found);
      if (rel.status !== "passed") return { id: cid, result: rel.status, evidenceRefs: [], trustLevel: "untrusted", gap: rel.gap };
    }
    return { id: found.id, result: found.result, evidenceRefs: found.evidenceRefs, trustLevel: "untrusted", gap: found.gap };
  };
  const fullCriteria: RequiredVerificationCriterionInput[] = [
    ...opts.step.requiredCriteriaIds.map((cid) => toCrit(cid, explicitById.get(cid))),
    ...sanitizedExplicit.filter((c) => !opts.step.requiredCriteriaIds.includes(c.id)).map((c) => toCrit(c.id, c)),
  ];
  const ticket: P.TicketRecord = {
    id: tid, commandId: `wave:${tid}`, title: opts.step.title, goal: opts.goal.assistantDistillation, scope: opts.usedSource,
    acceptance: opts.step.acceptanceText, role: opts.goal.owner, status: opts.state === "ready" ? "ready" : "waiting",
    envId: "local", workspaceDir: "", workerConversationId: 0, projectRevision: opts.plan.planRevision, runEpoch: opts.attemptNumber,
    createdAt: opts.plan.createdAt, updatedAt: opts.now, latestReport: report,
    delegation: { id: `del:${tid}`, fingerprint: "wave", rootTicketId: tid, mode: "standard", reworkCount: opts.step.reworkCount, owner: { provider: "kulo" }, executor: { envId: "local", role: opts.goal.owner, bindingKey: opts.usedSource } },
  };
  const receipt = evaluateWorkVerification({
    ticket, report, authorizationCurrent: true, isEvidenceReadable: opts.isEvidenceReadable,
    readEvidenceText: opts.readEvidenceText, extraVerifiedTexts: stepRefTexts, requiredCriteria: fullCriteria, pendingEffects: opts.pendingEffects, now: opts.now,
  });
  if (opts.isEvidenceReadable) {
    const unreadableStepRef = stepRefs.find((r) => !opts.isEvidenceReadable!(r));
    const normTk = parseContinuityTicketRef(opts.step.ticketId)?.ticketId;
    const hasVerifiedRef = Boolean(
      (opts.assetId && opts.isEvidenceReadable(opts.assetId))
      || (normTk && (opts.isEvidenceReadable(`ticket:${normTk}`) || opts.isEvidenceReadable(normTk)))
      || stepRefs.some((r) => opts.isEvidenceReadable!(r))
      || sanitizedExplicit.some((c) => ((c.rawEvidenceIds?.length ?? 0) > 0 || (c.evidenceRefs?.length ?? 0) > 0) && checkCritReadable(c)),
    );
    if (unreadableStepRef || hasUnreadableCrit || !hasVerifiedRef) {
      const idx = receipt.criteria.findIndex((c) => c.id === "deliverable_evidence");
      const gap = unreadableStepRef ? `步骤引用的持久化证据 '${unreadableStepRef}' 不存在或不可读。` : "缺少经真实账本、已验收工单或托管资产核实的可读证据。";
      const patched: P.VerificationCriterionResult = { id: "deliverable_evidence", result: "unverifiable", evidenceRefs: [], trustLevel: "untrusted", gap };
      if (idx >= 0) receipt.criteria[idx] = patched; else receipt.criteria.push(patched);
      if (receipt.verdict === "accepted") { receipt.verdict = "blocked"; receipt.summary = gap; }
    }
  }
  return receipt;
}

export function measureRealGoalProgress(
  plan: GoalWavePlan, wave: GoalWave, step: GoalWaveStep, receipt: VerificationReceipt,
  executed: Omit<ExecutedGoalWaveStep, "reserved">, isEvidenceReadable?: (idOrRef: string) => boolean,
): boolean {
  const snap = plan.progressSnapshot, deliverablePassed = receipt.criteria.find((c) => c.id === "deliverable_evidence")?.result === "passed";
  const nonReservedReq = step.requiredCriteriaIds.filter((id) => !isReservedBuiltinCriterionId(id));
  const substantiveIds = nonReservedReq.length ? new Set(nonReservedReq) : new Set(["deliverable_evidence", "acceptance_criteria"]);
  let hasProgress = false;
  for (const c of receipt.criteria) {
    const key = `${wave.id}:${step.id}:${c.id}`;
    if (substantiveIds.has(c.id) && c.result === "passed" && !snap.passedRequiredCriteria.includes(key)) { snap.passedRequiredCriteria.push(key); hasProgress = true; }
  }
  for (const evKey of executed.logicalEvidenceKeys) {
    if ((!isEvidenceReadable || isEvidenceReadable(evKey)) && !snap.verifiedEvidenceKeys.includes(evKey)) { snap.verifiedEvidenceKeys.push(evKey); hasProgress = true; }
  }
  if (receipt.verdict === "accepted") {
    const fp = canonicalFingerprint({ waveId: wave.id, stepId: step.id, assetId: executed.assetId ?? null, summary: executed.checkpointSummary, body: executed.deliverableText ?? "" });
    if (!snap.verifiedDeliverableFingerprints.includes(fp)) { snap.verifiedDeliverableFingerprints.push(fp); hasProgress = true; }
  }
  if (executed.assetId && deliverablePassed && (!isEvidenceReadable || isEvidenceReadable(executed.assetId)) && !snap.verifiedDeliverableFingerprints.includes(`asset:${executed.assetId}`)) {
    snap.verifiedDeliverableFingerprints.push(`asset:${executed.assetId}`); hasProgress = true;
  }
  const curBlockers = receipt.criteria.filter((c) => c.result !== "passed").map((c) => `${wave.id}:${step.id}:${c.id}`), prefix = `${wave.id}:${step.id}:`;
  if (receipt.criteria.find((c) => c.id === "execution_integrity")?.result === "passed" && snap.activeBlockers.some((b) => b.startsWith(prefix) && !curBlockers.includes(b))) hasProgress = true;
  snap.activeBlockers = [...snap.activeBlockers.filter((b) => !b.startsWith(prefix)), ...curBlockers];
  return hasProgress;
}

export const computeGoalConvergenceDigest = (doc: Readonly<GoalConvergenceDurableState>): string => canonicalFingerprint({
  committedEpoch: doc.committedEpoch, revision: doc.revision, backupFrozen: Boolean(doc.backupFrozen),
  plans: Object.keys(doc.plans).sort().map((gid) => ({
    gid, rev: doc.plans[gid]!.planRevision, brk: doc.plans[gid]!.breakerEpoch ?? 0, st: doc.plans[gid]!.status,
    w: doc.plans[gid]!.currentWaveIndex, frz: Boolean(doc.plans[gid]!.backupFrozen),
    steps: doc.plans[gid]!.waves.flatMap((w) => w.waveSteps.map((s) => `${w.id}:${s.id}:${s.status}:${s.attemptCount}:${s.reworkCount}:${s.recoveryCount}`)),
  })),
  effects: Object.keys(doc.externalEffects ?? {}).sort().map((k) => `${k}:${doc.externalEffects[k]!.goalId}:${doc.externalEffects[k]!.status}`),
});

export function computeCombinedContinuityEpoch(
  convDoc?: Readonly<GoalConvergenceDurableState>, contDoc?: Readonly<WorkContinuityDurableState>, handoffDoc?: Readonly<WorkHandoffDurableState>,
): number {
  const fCont = contDoc as Readonly<FreezableWorkContinuityState> | undefined;
  return (convDoc?.committedEpoch ?? 0) + (contDoc?.revision ?? 0) + (fCont?.mutationEpoch ?? 0) + (handoffDoc?.grantRevisionSeq ?? 0);
}

/** Exact `fedabda` v1 digest formula (without `frozenWakes` / `pendingWakes`) for seamless v1 -> v2 upgrade detection. */
export function computeCombinedContinuityDigestV1(
  convDoc?: Readonly<GoalConvergenceDurableState>, contDoc?: Readonly<WorkContinuityDurableState>, handoffDoc?: Readonly<WorkHandoffDurableState>,
): string {
  const fCont = contDoc as Readonly<FreezableWorkContinuityState> | undefined;
  const normConv: GoalConvergenceDurableState = convDoc
    ? { ...convDoc, plans: convDoc.plans ?? {}, externalEffects: convDoc.externalEffects ?? {}, relationshipProposals: convDoc.relationshipProposals ?? {} }
    : { revision: 0, committedEpoch: 0, plans: {}, externalEffects: {}, relationshipProposals: {} };
  return canonicalFingerprint({
    conv: computeGoalConvergenceDigest(normConv),
    contRev: contDoc?.revision ?? 0, contMut: fCont?.mutationEpoch ?? 0, contFrz: Boolean(fCont?.backupRestoreFrozen), cbSeq: contDoc?.checkBackSeq ?? 0,
    goals: Object.keys(contDoc?.goals ?? {}).sort().map((id) => {
      const g = contDoc!.goals[id]! as Readonly<FreezableGoalRecord>;
      return [g.id, g.status, g.generation, g.revision, g.owner, g.supervisors, g.authEpoch, Boolean(g.backupFrozen)];
    }),
    cbs: Object.keys(contDoc?.checkBacks ?? {}).sort().map((id) => {
      const cb = contDoc!.checkBacks[id]! as Readonly<FreezableCheckBackRecord>;
      return [cb.id, cb.goalId, cb.status, cb.generation, cb.revision, cb.dueAt, cb.pauseReason ?? null, Boolean(cb.backupFrozen)];
    }),
    grantSeq: handoffDoc?.grantRevisionSeq ?? 0,
  });
}

export function computeCombinedContinuityDigest(
  convDoc?: Readonly<GoalConvergenceDurableState>, contDoc?: Readonly<WorkContinuityDurableState>, handoffDoc?: Readonly<WorkHandoffDurableState>,
): string {
  const fCont = contDoc as Readonly<FreezableWorkContinuityState> | undefined;
  const normConv: GoalConvergenceDurableState = convDoc
    ? { ...convDoc, plans: convDoc.plans ?? {}, externalEffects: convDoc.externalEffects ?? {}, relationshipProposals: convDoc.relationshipProposals ?? {} }
    : { revision: 0, committedEpoch: 0, plans: {}, externalEffects: {}, relationshipProposals: {} };
  return canonicalFingerprint({
    conv: computeGoalConvergenceDigest(normConv),
    contRev: contDoc?.revision ?? 0, contMut: fCont?.mutationEpoch ?? 0, contFrz: Boolean(fCont?.backupRestoreFrozen), cbSeq: contDoc?.checkBackSeq ?? 0,
    goals: Object.keys(contDoc?.goals ?? {}).sort().map((id) => {
      const g = contDoc!.goals[id]! as Readonly<FreezableGoalRecord>;
      return [g.id, g.status, g.generation, g.revision, g.owner, g.supervisors, g.authEpoch, Boolean(g.backupFrozen)];
    }),
    cbs: Object.keys(contDoc?.checkBacks ?? {}).sort().map((id) => {
      const cb = contDoc!.checkBacks[id]! as Readonly<FreezableCheckBackRecord>;
      return [cb.id, cb.goalId, cb.status, cb.generation, cb.revision, cb.dueAt, cb.pauseReason ?? null, Boolean(cb.backupFrozen)];
    }),
    grantSeq: handoffDoc?.grantRevisionSeq ?? 0,
    frozenWakes: Object.keys(normConv.frozenPendingWakes ?? {}).sort(),
    pendingWakes: Object.keys(handoffDoc?.pendingWakes ?? {}).sort()
      .filter((k) => Boolean(handoffDoc!.pendingWakes![k] && handoffDoc!.pendingWakes![k]!.status !== "dispatched"))
      .map((k) => {
        const w = handoffDoc!.pendingWakes![k]!;
        return [w.idempotencyKey, w.key, w.ownerId, w.mode, w.status, w.generation, w.targetKey ?? null, w.topicId ?? null, w.authEpoch ?? null];
      }),
  });
}

export function readContinuityHighwater(stateDir: string): ContinuityHighwaterBeacon & { corrupted?: boolean } {
  const raw = readJsonFile<unknown>(path.join(stateDir, CONTINUITY_HIGHWATER_FILENAME), {
    fallback: { maxEpoch: 0, lastStateDigest: "" }, noFollow: true,
    onCorrupt: () => ({ maxEpoch: Number.MAX_SAFE_INTEGER, lastStateDigest: "corrupted", corrupted: true }),
  });
  if (!isRecord(raw) || typeof raw.maxEpoch !== "number" || !Number.isFinite(raw.maxEpoch) || raw.maxEpoch < 0) {
    return { maxEpoch: Number.MAX_SAFE_INTEGER, lastStateDigest: "corrupted", corrupted: true };
  }
  return compact({
    maxEpoch: raw.maxEpoch, lastStateDigest: typeof raw.lastStateDigest === "string" ? raw.lastStateDigest : "",
    digestVersion: typeof raw.digestVersion === "number" && Number.isSafeInteger(raw.digestVersion) && raw.digestVersion >= 1 ? raw.digestVersion : undefined,
    updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : undefined, corrupted: raw.corrupted === true ? true : undefined,
  });
}

export function advanceContinuityHighwater(
  stateDir: string, committedEpoch: number, lastStateDigest: string, now = Date.now(), digestVersion: number = CONTINUITY_DIGEST_VERSION,
): ContinuityHighwaterBeacon {
  const prev = readContinuityHighwater(stateDir);
  if (prev.corrupted) return prev;
  const advancing = committedEpoch >= prev.maxEpoch;
  const next: ContinuityHighwaterBeacon = compact({
    maxEpoch: Math.max(prev.maxEpoch, committedEpoch),
    lastStateDigest: advancing ? lastStateDigest : prev.lastStateDigest,
    digestVersion: advancing ? digestVersion : prev.digestVersion,
    updatedAt: now,
  });
  writeJsonFileAtomic(path.join(stateDir, CONTINUITY_HIGHWATER_FILENAME), next);
  return next;
}

/** Call ONLY after `harness.commit(...)` resolves — never inside an uncommitted `tx`! */
export async function syncContinuityHighwaterAfterCommit(
  harness: Harness, stateDir: string | undefined, now = Date.now(), ctx: Context = BG,
): Promise<ContinuityHighwaterBeacon | undefined> {
  if (!stateDir) return undefined;
  const [convSnap, contSnap, handoffSnap] = await Promise.all([
    harness.snapshot(GoalConvergenceDoc, ctx), harness.snapshot(WorkContinuityDoc, ctx), harness.snapshot(WorkHandoffDoc, ctx),
  ]);
  return advanceContinuityHighwater(stateDir, computeCombinedContinuityEpoch(convSnap, contSnap, handoffSnap), computeCombinedContinuityDigest(convSnap, contSnap, handoffSnap), now);
}

export function bumpEpochInMemory(doc: GoalConvergenceDurableState): void { doc.revision += 1; doc.committedEpoch += 1; }
export function assertAuthorizedSource(source: string, authorizedSources: readonly string[], label = "信息源"): string {
  const clean = reqContinuityText(source, label, 160);
  if (!authorizedSources.includes(clean)) throw new KuloHttpError(403, "unauthorized_source_expansion", `${label} '${clean}' 超出原始授权域，严禁静默扩权。`);
  return clean;
}

export function isPlanBackupFrozen(
  doc: Readonly<GoalConvergenceDurableState>, plan: Readonly<GoalWavePlan>, memReplica?: string, goal?: Readonly<GoalRecord>,
): boolean {
  const fGoal = goal as Readonly<FreezableGoalRecord> | undefined;
  const reconfirmed = Boolean(plan.reconfirmedByEntryId || fGoal?.reconfirmedByEntryId || doc.reconfirmedGoalIds?.[plan.goalId]);
  return Boolean(
    plan.backupFrozen || fGoal?.backupFrozen || plan.pauseReason === BACKUP_RESTORE_PAUSE_REASON
    || ((doc.unverifiedReplica || memReplica) && !reconfirmed) || (doc.backupFrozen && !reconfirmed && plan.status === "paused"),
  );
}

export function hasReconcileRequiredGoalExternalEffectInDoc(doc: Readonly<GoalConvergenceDurableState>, goalId: string): boolean {
  if (Object.values(doc.externalEffects ?? {}).some((e) => e.goalId === goalId && e.status === "reconcile_required")) return true;
  return Boolean(doc.plans[goalId]?.waves.some((w) => w.waveSteps.some((s) => s.status === "reconcile_required")));
}

export function hasPendingGoalExternalEffectInDoc(doc: Readonly<GoalConvergenceDurableState>, goalId: string): boolean {
  if (Object.values(doc.externalEffects ?? {}).some((e) => e.goalId === goalId && (e.status === "reconcile_required" || e.status === "in_flight"))) return true;
  return Boolean(doc.plans[goalId]?.waves.some((w) => w.waveSteps.some((s) =>
    s.status === "reconcile_required" || Boolean(s.inFlight?.externalEffectKey && !s.inFlight.effectVerified))));
}

export async function inspectLiveGoalAndSourceAuthInTx(
  tx: Tx, goal: Readonly<GoalRecord>,
  opts?: { plan?: Readonly<GoalWavePlan>; waveId?: string; step?: Readonly<Pick<GoalWaveStep, "id" | "ticketId" | "ticketRunEpoch">>; activeSource?: string; isSourceLive?: (source: string) => boolean | Promise<boolean> },
): Promise<{ goalValid: boolean; sourceValid: boolean }> {
  const [stateDoc, asstDoc, handoffDoc] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(WorkHandoffDoc)]);
  ensureWorkHandoffState(handoffDoc);
  if (goal.status === "cancelled") return { goalValid: false, sourceValid: false };
  const tp = goal.topicId === "root" ? stateDoc.topics?.root : stateDoc.topics?.[goal.topicId];
  if (tp && (tp.deletedAt !== undefined || tp.archived || tp.archivedFromRoot || Number(tp.conversationId) !== goal.conversationId)) return { goalValid: false, sourceValid: false };
  if (goal.owner !== "kulo" && stateDoc.workspaceAgents && Object.keys(stateDoc.workspaceAgents).length > 0) {
    const ag = stateDoc.workspaceAgents[goal.owner], agTp = ag?.topicId ? stateDoc.topics?.[ag.topicId] : undefined;
    if (!ag || ag.enabled === false || (agTp && (agTp.deletedAt !== undefined || agTp.archived || agTp.archivedFromRoot))) return { goalValid: false, sourceValid: false };
  }
  const grant = lookupGrantAlias(handoffDoc, `goal:${goal.id}`, "goal")?.grant;
  if (grant && (!isWorkGrantLiveInDocs(handoffDoc, stateDoc, asstDoc, grant) || grant.generation !== goal.generation || grant.ownerId !== goal.owner)) {
    return { goalValid: false, sourceValid: false };
  }
  const topicTid = goal.topicId || "root", topicGrant = lookupGrantAlias(handoffDoc, topicTid, "topic")?.grant;
  const topicDirect = topicTid === "root" ? "kulo" : directMemberOfTopic(stateDoc, topicTid);
  const topicOwnerTransferred = Boolean(
    topicGrant && (topicGrant.ownerTransferred === true || (topicGrant.ownerTransferred === undefined
      && (topicGrant.generation > 1 || (topicDirect !== undefined && topicGrant.ownerId !== topicDirect) || (topicTid === "root" && topicGrant.ownerId !== "kulo")))),
  );
  if (topicOwnerTransferred && (!grant || !isSelfOwnerTransferredGrant(grant, handoffDoc))) {
    if (!isWorkGrantLiveInDocs(handoffDoc, stateDoc, asstDoc, topicGrant) || goal.owner !== topicGrant!.ownerId) return { goalValid: false, sourceValid: false };
  }
  if (goal.authEpoch.startsWith("wa1:")) {
    const supervisors = grant?.supervisors ?? goal.supervisors, gens = grant ? [goal.generation] : [...new Set([goal.generation, 1])];
    const epochMatches = gens.some((gen) => goal.authEpoch === computeWorkTargetAuthEpoch(stateDoc, asstDoc, {
      targetKey: grant?.targetKey ?? `goal:${goal.id}`, topicId: grant?.topicId ?? goal.topicId,
      projectId: grant?.projectId !== undefined ? grant.projectId : goal.projectId, ownerId: goal.owner, supervisors, generation: gen,
    }));
    if (!epochMatches || (grant && grant.authEpoch !== goal.authEpoch)) return { goalValid: false, sourceValid: false };
  }
  if (opts?.step?.ticketId && !parseContinuityTicketRef(opts.step.ticketId)) return { goalValid: false, sourceValid: false };
  const parsedGoalTk = parseContinuityTicketRef(goal.ticketId), parsedStepTk = parseContinuityTicketRef(opts?.step?.ticketId);
  const normGoalTid = parsedGoalTk?.ticketId, normStepTid = parsedStepTk?.ticketId;
  const allTids = new Set<string>(extractReferencedTicketIds(stateDoc, {
    ticketId: normStepTid ?? normGoalTid, monitoringSignal: goal.monitoringSignal, deliveryTarget: goal.deliveryTarget, stopCondition: goal.stopCondition,
  }));
  if (normGoalTid) allTids.add(normGoalTid);
  if (normStepTid) allTids.add(normStepTid);
  const hasTicketsMap = Object.keys(stateDoc.tickets ?? {}).length > 0;
  for (const tid of allTids) {
    const liveTk = stateDoc.tickets?.[tid];
    if (!liveTk) {
      if (hasTicketsMap || tid === normStepTid || (tid === normGoalTid && goal.ticketRunEpoch !== undefined)) return { goalValid: false, sourceValid: false };
      continue;
    }
    if (liveTk.status === "closed" || liveTk.schedule?.deletedAt !== undefined || Boolean(liveTk.schedule?.plan?.cancelledAt)) return { goalValid: false, sourceValid: false };
    const pinned = opts?.plan?.pinnedTicketRunEpochs?.[tid];
    if (pinned !== undefined && liveTk.runEpoch !== pinned) return { goalValid: false, sourceValid: false };
    if (tid === normGoalTid) {
      if (goal.ticketRunEpoch !== undefined && liveTk.runEpoch !== goal.ticketRunEpoch) return { goalValid: false, sourceValid: false };
      if (parsedGoalTk?.declaredRunEpoch !== undefined && liveTk.runEpoch !== parsedGoalTk.declaredRunEpoch) return { goalValid: false, sourceValid: false };
    }
    if (tid === normStepTid) {
      if (opts?.step?.ticketRunEpoch !== undefined && liveTk.runEpoch !== opts.step.ticketRunEpoch) return { goalValid: false, sourceValid: false };
      if (parsedStepTk?.declaredRunEpoch !== undefined && liveTk.runEpoch !== parsedStepTk.declaredRunEpoch) return { goalValid: false, sourceValid: false };
      if (!isTicketCompatibleWithStepSource(liveTk, opts?.activeSource, goal, opts?.plan, opts?.step?.id, opts?.waveId)) return { goalValid: false, sourceValid: false };
    }
    if (!canAgentFollowOrControlTicketInDocs(stateDoc, asstDoc, handoffDoc.grants, goal.owner, liveTk, goal.topicId, goal.conversationId)) return { goalValid: false, sourceValid: false };
  }
  const src = opts?.activeSource?.trim();
  if (!src) return { goalValid: true, sourceValid: true };
  const app = src.split(":")[0]?.trim().toLowerCase() ?? "";
  if (asstDoc.mutedApps?.includes(src) || (app && asstDoc.mutedApps?.includes(app))) return { goalValid: true, sourceValid: false };
  if (app === "lark" && !isAssistantAppActive(asstDoc, src)) return { goalValid: true, sourceValid: false };
  if ((app === "spark" || app === "spark-mail") && !isAssistantAppActive(asstDoc, "spark")) return { goalValid: true, sourceValid: false };
  if ((app === "apple-health" || isHealthAppId(src)) && !isAssistantAppActive(asstDoc, "apple-health")) return { goalValid: true, sourceValid: false };
  if ((app === "home-assistant" || app === "ha") && !isAssistantAppActive(asstDoc, "home-assistant")) return { goalValid: true, sourceValid: false };
  if (opts?.isSourceLive && !(await opts.isSourceLive(src))) return { goalValid: true, sourceValid: false };
  return { goalValid: true, sourceValid: true };
}

export async function isLiveGoalAuthValidInTx(
  tx: Tx, goal: Readonly<GoalRecord>,
  activeSourceOrOpts?: string | { plan?: Readonly<GoalWavePlan>; waveId?: string; step?: Readonly<Pick<GoalWaveStep, "id" | "ticketId" | "ticketRunEpoch">>; activeSource?: string; isSourceLive?: (source: string) => boolean | Promise<boolean> },
): Promise<boolean> {
  const res = await inspectLiveGoalAndSourceAuthInTx(tx, goal, typeof activeSourceOrOpts === "string" ? { activeSource: activeSourceOrOpts } : activeSourceOrOpts);
  return res.goalValid && res.sourceValid;
}

export async function verifyForegroundUserEntryInTx(
  tx: Tx, conversationId: number | undefined, entryId: number | undefined, actionLabel: string,
): Promise<{ conversationId: number; text: string }> {
  if (!Number.isSafeInteger(entryId) || (entryId ?? 0) <= 0) throw scheduleAuthorityDenied(`${actionLabel}必须绑定真实前台用户消息条目凭据。`);
  const entry = await tx.entry(entryId as EntryId);
  if (!entry || (conversationId !== undefined && Number(entry.conversationId) !== conversationId) || !(KuloUserEntry.is(entry) || UserEntry.is(entry)) || isAutomaticScheduleTurnEntry(entry)) {
    throw scheduleAuthorityDenied(`${actionLabel}关联的消息条目不存在、跨会话或并非真实前台用户消息。`);
  }
  const text = extractUserEntryPlainText(entry).trim();
  if (!text || REJECT_CONFIRM_RE.test(text)) throw scheduleAuthorityDenied(`${actionLabel}缺少明确的用户前台确认指令。`);
  return { conversationId: Number(entry.conversationId), text };
}

export interface LiveEvidenceVerifierDocs {
  st?: Readonly<KuloDurableState>; asst?: Readonly<AssistantDurableState>; cont?: Readonly<WorkContinuityDurableState>;
  conv?: Readonly<GoalConvergenceDurableState>; handoff?: Readonly<WorkHandoffDurableState>; personal?: Readonly<PersonalityState>;
}

export async function buildHubWaveEvidenceVerifier(opts: {
  harness: Harness; assistantLedger: AssistantLedger; uploads: KuloUploadStore;
  goalId: string; waveId: string; stepId: string; conversationId: number;
  activeSource?: string; isSourceLive?: (source: string) => boolean | Promise<boolean>;
  candidateIds: readonly string[]; redact: (s: string) => string;
  livePersonalDoc?: Readonly<PersonalityState>; liveDocs?: LiveEvidenceVerifierDocs; ctx?: Context;
}): Promise<{ isEvidenceReadable: (idOrRef: string) => boolean; readEvidenceText: (assetId: string) => string | undefined; digestTexts: ReadonlyMap<string, string>; evidenceTextById: ReadonlyMap<string, string>; evidenceTexts: readonly string[] }> {
  const ctx = opts.ctx ?? BG, ld = opts.liveDocs;
  const [st, asst, cont, conv, handoff, personalSnap] = await Promise.all([
    ld?.st ? Promise.resolve(ld.st) : opts.harness.snapshot(KuloStateDoc, ctx),
    ld?.asst ? Promise.resolve(ld.asst) : opts.harness.snapshot(AssistantDoc, ctx),
    ld?.cont ? Promise.resolve(ld.cont) : opts.harness.snapshot(WorkContinuityDoc, ctx),
    ld?.conv ? Promise.resolve(ld.conv) : opts.harness.snapshot(GoalConvergenceDoc, ctx),
    ld?.handoff ? Promise.resolve(ld.handoff) : opts.harness.snapshot(WorkHandoffDoc, ctx),
    ld?.personal ? Promise.resolve(ld.personal) : opts.livePersonalDoc ? Promise.resolve(opts.livePersonalDoc) : opts.harness.snapshot(PersonalityDoc, ctx),
  ]);
  const goal = cont?.goals[opts.goalId], plan = conv?.plans[opts.goalId];
  const step = plan?.waves.find((w) => w.id === opts.waveId)?.waveSteps.find((s) => s.id === opts.stepId);
  const terms = forgottenForScope(personalSnap, goal?.projectId ?? null);
  const goalCid = goal?.conversationId ?? opts.conversationId, stepSource = (opts.activeSource ?? step?.activeSource)?.trim() ?? "";
  const stepSourceAuthorized = Boolean(stepSource && plan?.authorizedSources.includes(stepSource) && (!step || stepSource === step.primarySource || step.authorizedFallbackSources.includes(stepSource)));
  const liveCache = new Map<string, boolean>();
  const checkLive = async (src: string): Promise<boolean> => {
    if (!src) return false;
    if (liveCache.has(src)) return liveCache.get(src)!;
    const ok = opts.isSourceLive ? Boolean(await opts.isSourceLive(src)) : true;
    liveCache.set(src, ok); return ok;
  };
  const stepSourceLive = stepSource ? await checkLive(stepSource) : false;
  const srcMatchesStep = async (appId: string): Promise<boolean> => {
    const actualLive = appId ? await checkLive(appId) : false;
    return !isHealthAppId(appId) && isAssistantAppActive(asst, appId) && stepSourceAuthorized && stepSourceLive && actualLive && (appId === stepSource || appId.startsWith(`${stepSource}:`));
  };
  const verifiedIds = new Set<string>(), verifiedCleanTargets = new Set<string>(), evidenceTexts: string[] = [];
  const readableAssets = new Map<string, string>(), digestTexts = new Map<string, string>(), evidenceTextById = new Map<string, string>();
  const markVerified = (rawId: string, txt?: string) => {
    verifiedIds.add(rawId);
    const cleanTarget = rawId.replace(/[^A-Za-z0-9._/-]+/g, "_").slice(0, 80);
    verifiedCleanTargets.add(cleanTarget);
    if (txt?.trim()) { evidenceTextById.set(rawId, txt.trim()); evidenceTextById.set(cleanTarget, txt.trim()); }
  };
  const normStepTid = parseContinuityTicketRef(step?.ticketId)?.ticketId, normGoalTid = parseContinuityTicketRef(goal?.ticketId)?.ticketId;
  const checkAsset = (aid: string): boolean => {
    const loaded = opts.uploads.getUpload(aid);
    if (!loaded || loaded.record.internalOnly) return false;
    const convScopes = [`conversation:${goalCid}`, `conversation:${opts.conversationId}`], tkIds = [normStepTid, normGoalTid].filter((x): x is string => Boolean(x));
    const inBoundTicket = tkIds.some((tid) => Boolean(st?.tickets?.[tid]?.latestReport?.attachments?.some((a) => a.id === aid) || st?.tickets?.[tid]?.latestReport?.overflowAsset?.id === aid));
    const owned = convScopes.some((sc) => loaded.record.ownerId === sc || loaded.record.referenceScopes?.includes(sc))
      || tkIds.some((tid) => loaded.record.ownerId === `ticket:${tid}` || loaded.record.referenceScopes?.includes(`ticket:${tid}`)) || inBoundTicket;
    if (!owned) return false;
    let bytes: Buffer;
    try { bytes = opts.uploads.readUploadBytes(loaded); } catch { return false; }
    let assetTxt: string | undefined;
    if (loaded.record.kind === "file" && (loaded.record.mimeType.startsWith("text/") || loaded.record.mimeType === "application/json") && bytes.byteLength <= 256 * 1024) {
      const text = bytes.toString("utf8");
      if (findMatchingForgottenTerm(text, terms)) return false;
      readableAssets.set(aid, text); evidenceTexts.push(text); assetTxt = text;
    }
    markVerified(aid, assetTxt);
    return true;
  };
  const eventCandidates: string[] = [], digestCandidates: Array<{ raw: string; id: string }> = [];
  for (const raw of [...new Set(opts.candidateIds.map((x) => x.trim()).filter(Boolean))]) {
    if (raw.startsWith("att_")) { checkAsset(raw); continue; }
    if (raw.startsWith("digest:") || raw.startsWith("dig-")) { digestCandidates.push({ raw, id: raw.startsWith("digest:") ? raw.slice(7) : raw }); continue; }
    const isExplicitTkRef = /^ticket:/i.test(raw);
    const parsedTk = isExplicitTkRef ? parseContinuityTicketRef(raw) : (st?.tickets?.[raw] ? { ticketId: raw } : (raw.includes(":e") ? parseContinuityTicketRef(raw) : null));
    if (isExplicitTkRef && !parsedTk) continue;
    if (parsedTk && st?.tickets?.[parsedTk.ticketId]) {
      const tkId = parsedTk.ticketId, tk = st.tickets[tkId]!;
      if ((tkId !== normStepTid && tkId !== normGoalTid) || (normStepTid && tkId !== normStepTid)) continue;
      if (!goal || !isTicketCompatibleWithStepSource(tk, stepSource, goal, plan, step?.id, opts.waveId)) continue;
      const pinnedEpoch = plan?.pinnedTicketRunEpochs?.[tkId];
      const epochOk = (parsedTk.declaredRunEpoch === undefined || tk.runEpoch === parsedTk.declaredRunEpoch)
        && (tkId !== normStepTid || step?.ticketRunEpoch === undefined || tk.runEpoch === step.ticketRunEpoch)
        && (tkId !== normGoalTid || goal.ticketRunEpoch === undefined || tk.runEpoch === goal.ticketRunEpoch)
        && (pinnedEpoch === undefined || tk.runEpoch === pinnedEpoch);
      const authOk = canAgentFollowOrControlTicketInDocs(st, asst, handoff?.grants, goal.owner, tk, goal.topicId, goal.conversationId);
      const relayOk = tk.finalRelay?.state !== "withheld" && (!tk.finalRelay || tk.finalRelay.runEpoch === tk.runEpoch);
      const tkBody = `${tk.latestReport?.summary ?? ""}\n${tk.latestReport?.deliverable ?? ""}`;
      const verOk = !findMatchingForgottenTerm(tkBody, terms) && (isVerificationAcceptedForCurrentTicket(tk)
        || (tk.status === "ready" && tk.latestReport?.state === "ready" && evaluateWorkVerification({ ticket: tk, report: tk.latestReport, authorizationCurrent: true, isEvidenceReadable: (id) => !id.startsWith("att_") || checkAsset(id), readEvidenceText: (id) => readableAssets.get(id) }).verdict === "accepted"));
      if (authOk && stepSourceLive && epochOk && tk.status === "ready" && tk.latestReport?.state === "ready" && relayOk && verOk) {
        markVerified(raw, tkBody); markVerified(`ticket:${tkId}`, tkBody); markVerified(tkId, tkBody); evidenceTexts.push(tkBody);
      }
      continue;
    }
    if (!isExplicitTkRef) eventCandidates.push(raw);
  }
  if (eventCandidates.length) {
    for (const ev of await opts.assistantLedger.readEventsByIds(eventCandidates, opts.redact).catch(() => [])) {
      if (ev.bodyPrunedAt !== undefined || ev.messageMeta?.deleted === true) continue;
      const evTxt = `${ev.title ?? ""}\n${ev.body ?? ""}`.trim();
      if (findMatchingForgottenTerm(evTxt, terms)) continue;
      const verArg = ev.eventVersion ? { [ev.id]: ev.eventVersion } : undefined;
      const [srcOk, evAlive] = await Promise.all([srcMatchesStep(ev.appId), opts.assistantLedger.verifySourceEvents([ev.id], verArg).catch(() => false)]);
      if (srcOk && evAlive) { markVerified(ev.id, ev.body ?? evTxt); if (ev.body) evidenceTexts.push(ev.body); }
    }
  }
  if (digestCandidates.length) {
    const recent = await opts.assistantLedger.recentDigests({ limit: 200, includeNoise: true }).catch(() => ({ items: [] }));
    const byId = new Map(recent.items.map((d) => [String(d.id), d]));
    for (const dc of digestCandidates) {
      let hit = byId.get(dc.id);
      if (!hit) hit = (await opts.assistantLedger.searchDigests({ query: dc.id, limit: 20, foldShadowedNotifications: false }).catch(() => [])).find((d) => String(d.id) === dc.id);
      if (!hit || !(await srcMatchesStep(hit.appId)) || findMatchingForgottenTerm(hit.digest ?? "", terms)) continue;
      if (hit.eventIds?.length && !(await opts.assistantLedger.verifySourceEvents(hit.eventIds).catch(() => false))) continue;
      const dTxt = hit.digest?.trim();
      markVerified(dc.raw, dTxt); if (dTxt) { digestTexts.set(dc.raw, dTxt); evidenceTexts.push(dTxt); }
    }
  }
  const isEvidenceReadable = (idOrRef: string): boolean => {
    if (idOrRef.startsWith("att_")) return verifiedIds.has(idOrRef) || checkAsset(idOrRef);
    const assetBound = /^ev:(?:asset|overflow):.+:e\d+:p\d+:d[0-9a-f]{16}:([^:]+)$/.exec(idOrRef);
    if (assetBound) return assetBound[1]!.startsWith("att_") ? (verifiedIds.has(assetBound[1]!) || checkAsset(assetBound[1]!)) : verifiedIds.has(assetBound[1]!);
    const critBound = /^ev:criterion:.+:e\d+:p\d+:d[0-9a-f]{16}:([^:]+)$/.exec(idOrRef);
    if (critBound) return verifiedCleanTargets.has(critBound[1]!);
    if (idOrRef.startsWith("ev:")) return false;
    if (idOrRef.includes(":")) {
      const parts = idOrRef.split(":");
      if (parts.length >= 4 && parts[0] === opts.waveId && parts[1] === opts.stepId) return verifiedIds.has(parts.slice(3).join(":"));
    }
    return verifiedIds.has(idOrRef);
  };
  return { isEvidenceReadable, readEvidenceText: (aid) => readableAssets.get(aid), digestTexts, evidenceTextById, evidenceTexts };
}

const nonEmptyStr = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
function matchesAuthorizedSourceFamily(effectKind: string, canonicalTarget: string, activeSource: string | undefined): boolean {
  const srcFam = normConnectorFamily(activeSource?.split(":")[0]);
  if (!srcFam) return true;
  const kindFam = normConnectorFamily(effectKind.split(/[.:_/]/)[0]);
  const targetFam = normConnectorFamily(canonicalTarget.split(/[:/]/)[0]);
  return kindFam === srcFam && (!canonicalTarget.includes(":") && !canonicalTarget.includes("/") || targetFam === srcFam);
}

export async function verifyExternalEffectInHub(
  harness: Harness,
  probe: {
    goalId: string; waveId: string; stepId: string; externalEffectKey: string; reservedGeneration: number; reservedAuthEpoch: string;
    reservationId?: string; expectedEffectKind?: string; expectedCanonicalTarget?: string; expectedOperationDigest?: string;
  },
  ctx: Context = BG,
): Promise<ExternalEffectVerificationOutcome> {
  const key = probe.externalEffectKey.trim();
  if (!key) return { status: "unknown", reason: "externalEffectKey 为空" };
  const [acDoc, stDoc, contDoc, convDoc] = await Promise.all([
    harness.snapshot(ActionConfirmationsDoc, ctx), harness.snapshot(KuloStateDoc, ctx),
    harness.snapshot(WorkContinuityDoc, ctx), harness.snapshot(GoalConvergenceDoc, ctx),
  ]);
  const led = convDoc?.externalEffects?.[key], goal = contDoc?.goals?.[probe.goalId];
  const plan = convDoc?.plans?.[probe.goalId], step = plan?.waves.find((w) => w.id === probe.waveId)?.waveSteps.find((s) => s.id === probe.stepId);
  const actRes = plan?.activeReservations?.[`${probe.waveId}:${probe.stepId}`] ?? step?.inFlight;
  const expTopicId = led?.topicId ?? goal?.topicId, expConvId = led?.conversationId ?? goal?.conversationId;
  const expResId = nonEmptyStr(probe.reservationId) ?? nonEmptyStr(actRes?.reservationId) ?? nonEmptyStr(led?.reservationId);
  const expEffKind = nonEmptyStr(probe.expectedEffectKind) ?? nonEmptyStr(actRes?.expectedEffectKind) ?? nonEmptyStr(led?.expectedEffectKind) ?? nonEmptyStr(step?.expectedEffectKind);
  const expTarget = nonEmptyStr(probe.expectedCanonicalTarget) ?? nonEmptyStr(actRes?.expectedCanonicalTarget) ?? nonEmptyStr(led?.expectedCanonicalTarget) ?? nonEmptyStr(step?.expectedCanonicalTarget);
  const expDigest = nonEmptyStr(probe.expectedOperationDigest) ?? nonEmptyStr(actRes?.expectedOperationDigest) ?? nonEmptyStr(led?.expectedOperationDigest) ?? nonEmptyStr(step?.expectedOperationDigest);
  const expSource = nonEmptyStr(actRes?.activeSource) ?? nonEmptyStr(led?.activeSource) ?? nonEmptyStr(led?.source) ?? nonEmptyStr(step?.activeSource);
  if (!expResId || !expTarget || !expDigest) {
    return { status: "unknown", reason: `步骤或预留记录缺少冻结的 reservationId / expectedCanonicalTarget / expectedOperationDigest，拒绝回执验收` };
  }
  const expTicketId = parseContinuityTicketRef(led?.ticketId ?? step?.ticketId ?? goal?.ticketId)?.ticketId;
  const expTicketEpoch = led?.ticketRunEpoch ?? step?.ticketRunEpoch
    ?? (expTicketId ? ((expTicketId === parseContinuityTicketRef(goal?.ticketId)?.ticketId ? goal?.ticketRunEpoch : undefined) ?? plan?.pinnedTicketRunEpochs?.[expTicketId]) : undefined);
  const boundTk = expTicketId ? stDoc?.tickets?.[expTicketId] : undefined;
  const boundTkUnsettledOrDrifted = Boolean(expTicketId && (!boundTk || boundTk.status === "running" || boundTk.status === "pausing" || boundTk.status === "queued" || !boundTk.latestReport || (expTicketEpoch !== undefined && boundTk.runEpoch !== expTicketEpoch)));
  const stripped = key.startsWith("delivery:") ? key.slice(9).trim() : key;
  for (const rk of [...new Set([key, deliveryReceiptKey(key), stripped, deliveryReceiptKey(stripped)].filter(Boolean))]) {
    const dr = await harness.snapshot(DeliveryReceiptDoc, rk, ctx);
    if (!dr || dr.phase === "empty" || NON_EFFECT_DELIVERY_ACTIONS.has(dr.action) || /^(?:assistant\.item|chat\.|ui\.)/.test(dr.action)) continue;
    const ack = isRecord(dr.ack) ? dr.ack : {};
    const effKind = nonEmptyStr(ack.effectKind), canonTarget = nonEmptyStr(ack.canonicalTarget), opDigest = nonEmptyStr(ack.operationDigest), ackResId = nonEmptyStr(ack.reservationId);
    const hasPositiveAttribution = Boolean(
      effKind && !NON_EFFECT_DELIVERY_ACTIONS.has(effKind) && dr.action === effKind
      && (!nonEmptyStr(ack.expectedAction) || dr.action === nonEmptyStr(ack.expectedAction))
      && (!expEffKind || effKind === expEffKind) && matchesAuthorizedSourceFamily(effKind, canonTarget ?? "", expSource)
      && canonTarget === expTarget && opDigest === expDigest && ackResId === expResId
      && nonEmptyStr(ack.goalId) === probe.goalId && nonEmptyStr(ack.waveId) === probe.waveId && nonEmptyStr(ack.stepId) === probe.stepId
      && typeof ack.goalGeneration === "number" && Number.isSafeInteger(ack.goalGeneration) && ack.goalGeneration === probe.reservedGeneration
      && (ack.topicId === undefined || expTopicId === undefined || String(ack.topicId) === expTopicId)
      && (ack.conversationId === undefined || expConvId === undefined || Number(ack.conversationId) === Number(expConvId))
      && (!expTicketId || (typeof ack.ticketId === "string" && parseContinuityTicketRef(ack.ticketId)?.ticketId === expTicketId && (expTicketEpoch === undefined || ack.ticketRunEpoch === expTicketEpoch))),
    );
    if (!hasPositiveAttribution) continue;
    if (dr.phase === "admitted" || ack.delivery === "queued" || ack.status === "queued" || ack.status === "pending" || ack.pending === true) {
      return { status: "unknown", reason: `交付回执 ${key} 处于未完成排队/未决态` };
    }
    if (dr.phase === "complete") {
      if (ack.cancelled === true || ack.denied === true || ack.applied === false) return { status: "not_applied" };
      if (ack.ok === false) return { status: "unknown", reason: `交付回执 ${key} 未确认成功` };
      if (boundTkUnsettledOrDrifted && !(parseContinuityTicketRef(String(ack.ticketId ?? ""))?.ticketId === expTicketId && ack.ticketRunEpoch === expTicketEpoch)) {
        return { status: "unknown", reason: `关联工单 '${expTicketId}' 仍在运行无报告或执行代次已变更，拒绝凭非绑定回执确认生效` };
      }
      return { status: "applied", summary: `已从 DeliveryReceiptDoc (${dr.action}) 核实外部动作 ${key} 已完成` };
    }
  }
  const matchesRecordAttribution = (attr: Record<string, unknown>, fallbackKind?: string): boolean => {
    const effKind = nonEmptyStr(attr.effectKind) ?? fallbackKind;
    return Boolean(
      nonEmptyStr(attr.reservationId) === expResId && nonEmptyStr(attr.goalId) === probe.goalId
      && attr.goalGeneration === probe.reservedGeneration && nonEmptyStr(attr.waveId) === probe.waveId && nonEmptyStr(attr.stepId) === probe.stepId
      && nonEmptyStr(attr.canonicalTarget) === expTarget && nonEmptyStr(attr.operationDigest) === expDigest
      && (!expEffKind || effKind === expEffKind)
      && (!expTicketId || (parseContinuityTicketRef(nonEmptyStr(attr.ticketId))?.ticketId === expTicketId && (expTicketEpoch === undefined || attr.ticketRunEpoch === expTicketEpoch))),
    );
  };
  const matchedConf: PendingActionConfirmation | undefined = [...Object.values(acDoc?.byId ?? {}), ...Object.values(acDoc?.byCardId ?? {})].find((r) => {
    if (!r || (expConvId !== undefined && Number(r.conversationId) !== Number(expConvId))) return false;
    const keyHit = r.id === key || r.cardId === key || r.fingerprint === key
      || (r.payload.kind === "staged_apply" && r.payload.commandId === key) || (r.payload.kind === "host_action" && r.payload.requestId === key);
    if (!keyHit) return false;
    const rawPayload = isRecord(r.payload) ? r.payload : {};
    const attr = isRecord((rawPayload as { attribution?: unknown }).attribution) ? (rawPayload as { attribution: Record<string, unknown> }).attribution : rawPayload;
    return matchesRecordAttribution(attr, r.payload.kind);
  });
  if (matchedConf) {
    const eff = effectiveConfirmationEffect(matchedConf);
    if (eff === "confirmed" && matchedConf.status === "approved") return { status: "applied", summary: `已从 ActionConfirmationsDoc 核实确认动作 ${matchedConf.id} 已完成` };
    if (matchedConf.status === "denied" || eff === "failed_pre_dispatch" || ((matchedConf.status === "pending" || matchedConf.status === "pending_orchestrator") && eff === "none")) return { status: "not_applied" };
    return { status: "unknown", reason: matchedConf.lastError ?? `确认动作 ${matchedConf.id} 处于 ${eff} 未决态` };
  }
  if (expTicketId && boundTk && (expTicketEpoch === undefined || boundTk.runEpoch === expTicketEpoch)) {
    const stg = boundTk.workspaceStaging as (Record<string, unknown> & NonNullable<P.TicketRecord["workspaceStaging"]>) | undefined;
    if (stg?.appliedAt && (stg.appliedDigest === key || key === `ticket:${boundTk.id}:staged_apply`) && matchesRecordAttribution(stg, "staged_apply")) {
      return { status: "applied", summary: `已核实工单 ${boundTk.id} 暂存修改已合并落盘` };
    }
    const hitAction = boundTk.outwardActions?.find((a) =>
      (a.label === key || `ticket:${boundTk.id}:${a.kind}:${a.label}` === key || `${boundTk.id}:${a.label}` === key)
      && matchesRecordAttribution(a as unknown as Record<string, unknown>, a.kind));
    if (hitAction) {
      if (boundTk.status === "running" || boundTk.status === "pausing" || boundTk.status === "queued" || !boundTk.latestReport || boundTk.externalExecution?.uncertainReason) {
        return { status: "unknown", reason: `关联工单 ${boundTk.id} 仍在运行或终态未决` };
      }
      return { status: "applied", summary: `已核实工单 ${boundTk.id} 外部动作回执 (${hitAction.kind}:${hitAction.label})` };
    }
  }
  return { status: "unknown", reason: `未找到外部动作 '${key}' 的完整正向归属持久化回执，Fail-Closed 拒绝盲目重放` };
}
