import { createHash } from "node:crypto";
import path from "node:path";
import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import { defineDoc, UserEntry, type ConversationId, type EntryId, type Harness, type JsonObject, type Tx } from "@earendil-works/pi-durable";
import type * as P from "@kulo/protocol";
import type { ChatAttachment, IdentitySaved, IdentityVersion, VerificationReceipt } from "@kulo/protocol";
import { ActionConfirmationsDoc, effectiveConfirmationEffect, type PendingActionConfirmation } from "./action-confirmations.js";
import type { AssistantLedger } from "./assistant-ledger.js";
import { AssistantDoc, isAssistantAppActive, isHealthAppId } from "./assistant-state.js";
import { canonicalFingerprint } from "./capability-helpers.js";
import { KuloHttpError } from "./core/errors.js";
import { readJsonFile, writeJsonFileAtomic } from "./core/json-store.js";
import { compact, isRecord } from "./core/validation.js";
import { DeliveryReceiptDoc, deliveryReceiptKey } from "./delivery-receipts.js";
import { isUneditedIdentityPlaceholder, type KuloIdentityFiles } from "./identity-files.js";
import { isSafeMemoryText } from "./memory-helpers.js";
import { checkRelationshipAntiWipe, findMatchingForgottenTerm, PersonalityDoc, stripAllForgottenTermsFromMarkdown } from "./personality.js";
import { forgottenForScope } from "./personality-doc.js";
import { computeWorkTargetAuthEpoch, extractUserEntryPlainText, isAutomaticScheduleTurnEntry, scheduleAuthorityDenied } from "./schedule-authority.js";
import { KuloStateDoc } from "./state.js";
import { KuloUserEntry } from "./ui-cards.js";
import type { KuloUploadStore } from "./uploads.js";
import { canAgentFollowOrControlTicketInDocs, cloneContinuity as clone, continuityUid, ensureWorkContinuityState, extractReferencedTicketIds, normalizeContinuityTicketId, reqContinuityText, WorkContinuityDoc, type CheckBackRecord, type GoalRecord, type WorkContinuityDurableState } from "./work-continuity-doc.js";
import { directMemberOfTopic, ensureWorkHandoffState, isSelfOwnerTransferredGrant, isWorkGrantLiveInDocs, lookupGrantAlias, WorkHandoffDoc, type PendingOwnerWakeRecord, type WorkHandoffDurableState } from "./work-handoff.js";
import { evaluateWorkVerification, isVerificationAcceptedForCurrentTicket, type RequiredVerificationCriterionInput, type VerificationContentSourceKind } from "./work-verification.js";

export const CONTINUITY_HIGHWATER_FILENAME = "continuity-highwater.json" as const;
export const BACKUP_RESTORE_PAUSE_REASON = "检测到旧备份恢复，已冻结历史自动任务，请重新确认授权" as const;
export const MAX_STEP_AUTO_RETRIES = 1, NO_PROGRESS_CIRCUIT_BREAKER_THRESHOLD = 2;

export type GoalWaveStepStatus = "pending" | "in_flight" | "rework_pending" | "reconcile_required" | "accepted" | "failed" | "blocked" | "paused";
export type GoalWaveStatus = "pending" | "running" | "paused" | "blocked" | "completed";
export type GoalWavePlanStatus = "active" | "paused" | "blocked" | "completed" | "cancelled";
export type CircuitBreakerTriggerKind = "consecutive_no_progress" | "chain_retry_exhausted" | "auth_expired" | "unknown_external_effect";
export type ExternalEffectLedgerStatus = "in_flight" | "reconcile_required" | "applied" | "not_applied";
export type WaveStepAttemptOutcome = "in_flight" | "accepted" | "rework" | "failed" | "circuit_broken" | "reconcile_required" | "interrupted_reset" | "stale_generation" | "backup_frozen_reset";

export interface WaveStepAttemptRecord { attemptNumber: number; generation: number; reservationId: string; activeSource: string; reservedAt: number; settledAt?: number; outcome: WaveStepAttemptOutcome }
export interface InFlightWaveStep {
  reservationId: string; reservedGeneration: number; reservedAuthEpoch: string; reservedBreakerEpoch?: number;
  reservedPlanRevision?: number; activeSource: string; attemptNumber: number; externalEffectKey?: string; effectVerified?: boolean; reservedAt: number;
}
export interface GoalWaveStep {
  id: string; title: string; required: boolean; primarySource: string; authorizedFallbackSources: string[]; activeSource: string; triedSources: string[];
  ticketId?: string; ticketRunEpoch?: number; evidenceIds?: string[]; assetIds?: string[]; acceptanceText?: string; requiredCriteriaIds: string[];
  externalEffectKey?: string; status: GoalWaveStepStatus; attemptCount: number; reworkCount: number; recoveryCount: number;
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
  backupFrozen?: boolean; currentWaveIndex: number; waves: GoalWave[]; status: GoalWavePlanStatus; pauseReason?: string;
  circuitBreakerReason?: string; circuitBreaker?: GoalCircuitBreakerState; progressSnapshot: GoalProgressSnapshot;
  reconfirmedByEntryId?: number; createdAt: number; updatedAt: number;
}
export interface ExternalEffectLedgerRecord {
  externalEffectKey: string; goalId: string; goalGeneration?: number; goalAuthEpoch?: string; planRevision: number; waveId: string; stepId: string;
  reservationId: string; reservedGeneration: number; reservedAuthEpoch: string; activeSource?: string; source: string;
  ticketId?: string; ticketRunEpoch?: number; topicId?: string; conversationId?: number;
  status: ExternalEffectLedgerStatus; verifiedSummary?: string; verifiedAssetId?: string; lastReason?: string; createdAt: number; updatedAt: number;
}
export interface ReservedGoalWaveStep {
  goalId: string; waveId: string; stepId: string; planRevision: number; authorizedSources: string[]; authorizedFallbackSources: string[];
  requiredCriteriaIds: string[]; acceptanceText?: string; reservation: InFlightWaveStep;
}
export interface StepRunnerOutput {
  state?: "ready" | "failed" | "blocked"; summary: string; deliverable?: string; sourceUnavailable?: boolean; requestedFallbackSource?: string;
  effectVerified?: boolean; pendingEffects?: readonly string[];
  criteria?: ReadonlyArray<{ id: string; result: P.VerificationCriterionStatus; evidenceIds?: readonly string[]; evidenceRefs?: readonly string[]; gap?: string }>;
}
export interface ExecutedGoalWaveStep {
  reserved: ReservedGoalWaveStep; usedSource: string; triedSources: string[]; state: "ready" | "failed" | "blocked";
  checkpointSummary: string; deliverableText?: string; assetId?: string; effectVerified?: boolean; effectAttempted?: boolean; authExpired?: boolean;
  pendingEffects: string[]; delegationInjectionIgnored: boolean; criteria: Array<RequiredVerificationCriterionInput & { rawEvidenceIds?: string[] }>;
  logicalEvidenceKeys: string[]; error?: string;
}
export interface RelationshipFactInput { id?: string; text: string; epistemic: "confirmed" | "inferred"; sourceKind?: VerificationContentSourceKind; privateHealth?: boolean }
export interface RelationshipEvolutionProposal {
  id: string; conversationId: number; topicId: string; status: "pending_confirmation" | "applied" | "rejected";
  proposedByEntryId: number; minConfirmEntryId: number; expectedSha256: string | null; expectedRelationshipSha256: string | null; directoryRevision: number;
  baseContent: string; proposedContent: string; unifiedDiff: string; summary: string; confirmedFactRefs: string[]; payloadHash: string;
  confirmToken?: string; confirmedByEntryId?: number; appliedAt?: number; createdAt: number; updatedAt: number;
}
export interface ContinuityHighwaterBeacon { maxEpoch: number; lastStateDigest: string; updatedAt?: number }
export interface GoalConvergenceDurableState {
  revision: number; committedEpoch: number; backupFrozen?: boolean; backupFreezeReason?: string; unverifiedReplica?: boolean;
  frozenAfterEntryIdByConv?: Record<string, number>; reconfirmedGoalIds?: Record<string, number>;
  frozenPendingWakes?: Record<string, PendingOwnerWakeRecord>;
  consumedGoalReconfirmEntries?: Record<string, { goalIds: string[]; allowBatchAll: boolean }>;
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

const PSYCH_EVAL_RE = /(?:依恋类型|人格障碍|心理画像|自恋型|讨好型人格|焦虑型依恋|精神分析|neurotic|narcissis|attachment\s+style)/iu;
const REJECT_CONFIRM_RE = /^(?:拒绝|不同意|不确认|取消|不要|别改|算了|暂不|no\b|reject\b|cancel\b|decline\b)/iu;
const NEGATED_INTENT_RE = /(?:不(?:要|用|必|同意|确认|批准|应用|保存|改|更新|恢复|继续|执行)|别(?:改|存|保存|应用|更新|恢复|继续|执行)|暂不|先不|先别|算了|取消|拒绝|撤回|\b(?:do\s+not|don't|never|no|not|cancel|reject|decline|hold\s+off|wait)\b)/iu;
const INTERROGATIVE_RE = /[?？]|(?:吗|呢|星期几|几点|什么意思|怎么弄|为什么|怎么样|如何)\s*$/u;
const REL_APPROVE_VERB_RE = /(?:确认|同意|批准|应用|保存|采纳|写入|按这个(?:改|更新|保存)|就这么改|\b(?:yes|confirm|confirmed|approve|approved|apply|save)\b)/iu;
const REL_TOPIC_HINT_RE = /(?:协作|关系|相处|偏好|习惯|提案|relationship(?:\.md)?|collaboration|proposal|preference)/iu;
const GOAL_RECONFIRM_ACTION_RE = /(?:恢复|解冻|重新确认|重新启用|重启|继续(?:执行|推进|跟进|运行|恢复)|确认(?:恢复|继续|执行|解冻)|\b(?:reconfirm|unfreeze|resume|restart|continue\s+(?:executing|running|the\s+goal|goal|task))\b)/iu;
const GOAL_RECONFIRM_NOUN_RE = /(?:目标|任务|计划|波次|复查|冻结|备份|\b(?:goal|goals|task|tasks|plan|wave|check[-_ ]?back|frozen|restored)\b)/iu;
const GOAL_RECONFIRM_JOKE_RE = /(?:讲(?:个|刚才的|一个)?笑话|讲故事|聊(?:天|刚才)|说刚才的话|\btell\s+(?:the\s+|a\s+)?joke\b)/iu;
const NON_EFFECT_DELIVERY_ACTIONS = new Set([
  "chat.send", "chat.abort", "chat.retry", "assistant.event",
  "ticket.steer", "ticket.retry", "ticket.stop", "ticket.close", "ticket.resume_override",
  "schedule.stop", "schedule.delete",
]);
const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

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
  pendingEffects: readonly string[]; isEvidenceReadable?: (idOrRef: string) => boolean; readEvidenceText?: (assetId: string) => string | undefined; now: number;
}): VerificationReceipt {
  const tid = `${opts.goal.id}:${opts.waveId}:${opts.step.id}`;
  const report: P.WorkerReportRecord = compact({
    state: opts.state, summary: opts.summary, deliverable: opts.deliverable,
    attachments: opts.assetId ? [mkStepAttachment(opts.assetId, opts.step.id, opts.deliverable?.length ?? 1)] : undefined, at: opts.now,
  });
  const explicitById = new Map(opts.explicitCriteria.map((c) => [c.id, c]));
  const checkCritReadable = (c: RequiredVerificationCriterionInput & { rawEvidenceIds?: readonly string[] }): boolean => {
    if (!opts.isEvidenceReadable) return true;
    const rawIds = c.rawEvidenceIds ?? [], refs = c.evidenceRefs ?? [];
    if (c.result === "passed" && rawIds.length === 0 && refs.length === 0) return false;
    return rawIds.every((id) => opts.isEvidenceReadable!(id)) && refs.every((r) => opts.isEvidenceReadable!(r));
  };
  let hasUnreadableCrit = false;
  const toCrit = (cid: string, found?: RequiredVerificationCriterionInput & { rawEvidenceIds?: readonly string[] }): RequiredVerificationCriterionInput => {
    if (!found) return { id: cid, result: "unverifiable", evidenceRefs: [], trustLevel: "untrusted", gap: `缺少必需验收项 ${cid} 的结果与证据。` };
    if (checkCritReadable(found)) return { id: found.id, result: found.result, evidenceRefs: found.evidenceRefs, trustLevel: "untrusted", gap: found.gap };
    hasUnreadableCrit = true;
    return { id: cid, result: "unverifiable", evidenceRefs: [], trustLevel: "untrusted", gap: `验收项 ${cid} 引用的证据不存在或不可读。` };
  };
  const fullCriteria: RequiredVerificationCriterionInput[] = [
    ...opts.step.requiredCriteriaIds.map((cid) => toCrit(cid, explicitById.get(cid))),
    ...opts.explicitCriteria.filter((c) => !opts.step.requiredCriteriaIds.includes(c.id)).map((c) => toCrit(c.id, c)),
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
    readEvidenceText: opts.readEvidenceText, requiredCriteria: fullCriteria, pendingEffects: opts.pendingEffects, now: opts.now,
  });
  if (opts.isEvidenceReadable) {
    const stepRefs = [...(opts.step.evidenceIds ?? []), ...(opts.step.assetIds ?? [])];
    const unreadableStepRef = stepRefs.find((r) => !opts.isEvidenceReadable!(r));
    const normTk = normalizeContinuityTicketId(opts.step.ticketId);
    const hasVerifiedRef = Boolean(
      (opts.assetId && opts.isEvidenceReadable(opts.assetId))
      || (normTk && (opts.isEvidenceReadable(`ticket:${normTk}`) || opts.isEvidenceReadable(normTk)))
      || stepRefs.some((r) => opts.isEvidenceReadable!(r))
      || opts.explicitCriteria.some((c) => ((c.rawEvidenceIds?.length ?? 0) > 0 || (c.evidenceRefs?.length ?? 0) > 0) && checkCritReadable(c)),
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
  const substantiveIds = step.requiredCriteriaIds.length ? new Set(step.requiredCriteriaIds) : new Set(["deliverable_evidence", "acceptance_criteria"]);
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
    updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : undefined, corrupted: raw.corrupted === true ? true : undefined,
  });
}

export function advanceContinuityHighwater(stateDir: string, committedEpoch: number, lastStateDigest: string, now = Date.now()): ContinuityHighwaterBeacon {
  const prev = readContinuityHighwater(stateDir);
  if (prev.corrupted) return prev;
  const next: ContinuityHighwaterBeacon = {
    maxEpoch: Math.max(prev.maxEpoch, committedEpoch),
    lastStateDigest: committedEpoch >= prev.maxEpoch ? lastStateDigest : prev.lastStateDigest,
    updatedAt: now,
  };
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

export function hasPendingGoalExternalEffectInDoc(doc: Readonly<GoalConvergenceDurableState>, goalId: string): boolean {
  if (Object.values(doc.externalEffects ?? {}).some((e) => e.goalId === goalId && (e.status === "in_flight" || e.status === "reconcile_required"))) return true;
  return Boolean(doc.plans[goalId]?.waves.some((w) => w.waveSteps.some((s) =>
    s.status === "reconcile_required" || Boolean(s.inFlight?.externalEffectKey && !s.inFlight.effectVerified))));
}

export async function inspectLiveGoalAndSourceAuthInTx(
  tx: Tx, goal: Readonly<GoalRecord>,
  opts?: { plan?: Readonly<GoalWavePlan>; step?: Readonly<Pick<GoalWaveStep, "ticketId" | "ticketRunEpoch">>; activeSource?: string; isSourceLive?: (source: string) => boolean | Promise<boolean> },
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
  const normGoalTid = normalizeContinuityTicketId(goal.ticketId), normStepTid = normalizeContinuityTicketId(opts?.step?.ticketId);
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
    if (tid === normGoalTid) {
      const exp = goal.ticketRunEpoch ?? pinned;
      if (exp !== undefined && liveTk.runEpoch !== exp) return { goalValid: false, sourceValid: false };
    }
    if (tid === normStepTid) {
      const exp = opts?.step?.ticketRunEpoch ?? (normStepTid === normGoalTid ? goal.ticketRunEpoch : undefined) ?? pinned;
      if (exp !== undefined && liveTk.runEpoch !== exp) return { goalValid: false, sourceValid: false };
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
  activeSourceOrOpts?: string | { plan?: Readonly<GoalWavePlan>; step?: Readonly<Pick<GoalWaveStep, "ticketId" | "ticketRunEpoch">>; activeSource?: string; isSourceLive?: (source: string) => boolean | Promise<boolean> },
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

export function hasExplicitRelationshipApprovalIntent(text: string, proposalId?: string, confirmToken?: string): boolean {
  const clean = text.trim();
  if (!clean || REJECT_CONFIRM_RE.test(clean) || NEGATED_INTENT_RE.test(clean) || INTERROGATIVE_RE.test(clean) || !REL_APPROVE_VERB_RE.test(clean)) return false;
  return Boolean((proposalId && clean.includes(proposalId)) || (confirmToken && clean.includes(confirmToken)) || REL_TOPIC_HINT_RE.test(clean));
}

function assertRelationshipProposalTargetMatches(
  text: string, prop: Readonly<RelationshipEvolutionProposal>, all: Readonly<Record<string, RelationshipEvolutionProposal>>,
): void {
  const clean = text.trim();
  const mismatch = () => new KuloHttpError(403, "proposal_target_mismatch", "用户消息明确指向的演进提案目标与当前提交确认的 proposalId 不匹配，拒绝串单写入。");
  for (const m of clean.matchAll(/\brelprop_[A-Za-z0-9_-]+/gu)) if (m[0] !== prop.id) throw mismatch();
  for (const m of clean.matchAll(/\breltok_[A-Za-z0-9_-]+/gu)) if (m[0] !== prop.confirmToken) throw mismatch();
  const convProps = Object.values(all).filter((p) => p.conversationId === prop.conversationId).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  const pendingProps = convProps.filter((p) => p.status === "pending_confirmation");
  const ordMap: Record<string, number> = { a: 0, "1": 0, "一": 0, b: 1, "2": 1, "二": 1, c: 2, "3": 2, "三": 2, d: 3, "4": 3, "四": 3 };
  const hasExplicitLabel = (p: Readonly<RelationshipEvolutionProposal>, lbl: string) =>
    p.id.toLowerCase() === lbl.toLowerCase() || new RegExp(`(?:(?:提案|方案|\\bproposal)\\s*#?|^)\\s*${escRe(lbl)}(?![A-Za-z0-9_-])`, "iu").test(p.summary);
  let matchedByDesignator = false;
  for (const m of clean.matchAll(/(?:提案|方案|\bproposal)\s*#?([A-Za-z0-9一二三四]+)(?![A-Za-z0-9_-])/giu)) {
    const lbl = m[1]!.trim();
    if (!lbl || /^rel(?:ationship|prop|tok)/i.test(lbl) || lbl === prop.id) continue;
    if (hasExplicitLabel(prop, lbl)) { matchedByDesignator = true; continue; }
    if (convProps.some((o) => o.id !== prop.id && hasExplicitLabel(o, lbl))) throw mismatch();
    const ord = ordMap[lbl.toLowerCase()];
    if (ord !== undefined && (pendingProps.length > 1 ? pendingProps : convProps)[ord]?.id === prop.id) { matchedByDesignator = true; continue; }
    throw mismatch();
  }
  const phrasesOf = (p: Readonly<RelationshipEvolutionProposal>) => [
    p.summary.trim(),
    ...p.unifiedDiff.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).map((l) => l.replace(/^\+\s*(?:-\s*)?/, "").trim()),
  ].filter((s) => s.length >= 3);
  const propPhrases = phrasesOf(prop);
  const hitsProp = clean.includes(prop.id) || Boolean(prop.confirmToken && clean.includes(prop.confirmToken)) || matchedByDesignator || propPhrases.some((ph) => clean.includes(ph));
  for (const other of convProps) {
    if (other.id === prop.id) continue;
    if (clean.includes(other.id) || (other.confirmToken && clean.includes(other.confirmToken))) throw mismatch();
    if (phrasesOf(other).some((ph) => !propPhrases.includes(ph) && clean.includes(ph)) && !hitsProp) throw mismatch();
  }
  if (pendingProps.length > 1 && !hitsProp) throw mismatch();
}

export const isBatchReconfirmAllGoalsIntent = (text: string): boolean =>
  /(?:(?:恢复|解冻|重启|重新确认|继续执行)\s*(?:全部|所有|全量|各项)\s*(?:冻结|历史|恢复)?(?:的)?\s*(?:目标|任务|计划)|(?:全部|所有)\s*(?:冻结)?(?:目标|任务)\s*(?:都|均|全部)?\s*(?:恢复|解冻|继续执行)|\b(?:resume|unfreeze|reconfirm)\s+all\s+(?:frozen\s+|restored\s+)?(?:goals|tasks)\b)/iu.test(text.trim());

export function doesTextMatchGoalTarget(text: string, goal: Readonly<GoalRecord>, peers: readonly Readonly<GoalRecord>[] = []): boolean {
  const clean = text.trim();
  if (!clean) return false;
  if (clean.includes(goal.id)) return true;
  const dist = goal.assistantDistillation.trim(), words = goal.userWords.trim();
  if ((dist.length >= 2 && clean.includes(dist)) || (words.length >= 2 && clean.includes(words))) return true;
  const otherText = peers.filter((p) => p.id !== goal.id).map((p) => `${p.assistantDistillation}\n${p.userWords}`).join("\n");
  return `${dist} ${words}`.split(/[\s,，。；;：:、/()（）「」【】[\]\-]+/u).map((t) => t.trim()).filter((t) => t.length >= 4)
    .some((t) => clean.includes(t) && !otherText.includes(t));
}

export function hasExplicitGoalReconfirmIntent(text: string, goalId?: string, goal?: Readonly<GoalRecord>): boolean {
  const clean = text.trim();
  if (!clean || REJECT_CONFIRM_RE.test(clean) || NEGATED_INTENT_RE.test(clean) || INTERROGATIVE_RE.test(clean) || GOAL_RECONFIRM_JOKE_RE.test(clean)) return false;
  if (goalId && clean.includes(goalId) && (REL_APPROVE_VERB_RE.test(clean) || GOAL_RECONFIRM_ACTION_RE.test(clean))) return true;
  return GOAL_RECONFIRM_ACTION_RE.test(clean) && (GOAL_RECONFIRM_NOUN_RE.test(clean) || Boolean(goal && doesTextMatchGoalTarget(clean, goal)));
}

export async function buildHubWaveEvidenceVerifier(opts: {
  harness: Harness; assistantLedger: AssistantLedger; uploads: KuloUploadStore;
  goalId: string; waveId: string; stepId: string; conversationId: number;
  activeSource?: string; isSourceLive?: (source: string) => boolean | Promise<boolean>;
  candidateIds: readonly string[]; redact: (s: string) => string; ctx?: Context;
}): Promise<{ isEvidenceReadable: (idOrRef: string) => boolean; readEvidenceText: (assetId: string) => string | undefined; digestTexts: ReadonlyMap<string, string> }> {
  const ctx = opts.ctx ?? BG;
  const [st, asst, cont, conv, handoff] = await Promise.all([
    opts.harness.snapshot(KuloStateDoc, ctx), opts.harness.snapshot(AssistantDoc, ctx),
    opts.harness.snapshot(WorkContinuityDoc, ctx), opts.harness.snapshot(GoalConvergenceDoc, ctx), opts.harness.snapshot(WorkHandoffDoc, ctx),
  ]);
  const goal = cont?.goals[opts.goalId], plan = conv?.plans[opts.goalId];
  const step = plan?.waves.find((w) => w.id === opts.waveId)?.waveSteps.find((s) => s.id === opts.stepId);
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
  const verifiedIds = new Set<string>(), verifiedCleanTargets = new Set<string>();
  const readableAssets = new Map<string, string>(), digestTexts = new Map<string, string>();
  const markVerified = (rawId: string) => { verifiedIds.add(rawId); verifiedCleanTargets.add(rawId.replace(/[^A-Za-z0-9._/-]+/g, "_").slice(0, 80)); };
  const normStepTid = normalizeContinuityTicketId(step?.ticketId), normGoalTid = normalizeContinuityTicketId(goal?.ticketId);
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
    markVerified(aid);
    if (loaded.record.kind === "file" && (loaded.record.mimeType.startsWith("text/") || loaded.record.mimeType === "application/json") && bytes.byteLength <= 256 * 1024) {
      readableAssets.set(aid, bytes.toString("utf8"));
    }
    return true;
  };
  const eventCandidates: string[] = [], digestCandidates: Array<{ raw: string; id: string }> = [];
  for (const raw of [...new Set(opts.candidateIds.map((x) => x.trim()).filter(Boolean))]) {
    if (raw.startsWith("att_")) { checkAsset(raw); continue; }
    if (raw.startsWith("digest:") || raw.startsWith("dig-")) { digestCandidates.push({ raw, id: raw.startsWith("digest:") ? raw.slice(7) : raw }); continue; }
    const tkId = raw.startsWith("ticket:") ? raw.slice(7).split(":")[0]! : (st?.tickets?.[raw] ? raw : undefined);
    if (tkId && st?.tickets?.[tkId]) {
      if ((tkId !== normStepTid && tkId !== normGoalTid && !plan?.pinnedTicketRunEpochs?.[tkId]) || (normStepTid && tkId !== normStepTid)) continue;
      const tk = st.tickets[tkId]!;
      const expEpoch = (tkId === normStepTid ? step?.ticketRunEpoch : undefined) ?? (tkId === normGoalTid ? goal?.ticketRunEpoch : undefined) ?? plan?.pinnedTicketRunEpochs?.[tkId];
      const authOk = goal ? canAgentFollowOrControlTicketInDocs(st, asst, handoff?.grants, goal.owner, tk, goal.topicId, goal.conversationId) : false;
      const relayOk = tk.finalRelay?.state !== "withheld" && (!tk.finalRelay || tk.finalRelay.runEpoch === tk.runEpoch);
      const verOk = isVerificationAcceptedForCurrentTicket(tk)
        || (tk.status === "ready" && tk.latestReport?.state === "ready" && evaluateWorkVerification({ ticket: tk, report: tk.latestReport, authorizationCurrent: true, isEvidenceReadable: (id) => !id.startsWith("att_") || checkAsset(id), readEvidenceText: (id) => readableAssets.get(id) }).verdict === "accepted");
      if (authOk && stepSourceLive && tk.status === "ready" && tk.latestReport?.state === "ready" && (expEpoch === undefined || tk.runEpoch === expEpoch) && relayOk && verOk) {
        markVerified(raw); markVerified(`ticket:${tkId}`); markVerified(tkId);
      }
      continue;
    }
    eventCandidates.push(raw);
  }
  if (eventCandidates.length) {
    for (const ev of await opts.assistantLedger.readEventsByIds(eventCandidates, opts.redact).catch(() => [])) {
      if (ev.bodyPrunedAt !== undefined || ev.messageMeta?.deleted === true) continue;
      const [srcOk, evAlive] = await Promise.all([srcMatchesStep(ev.appId), opts.assistantLedger.verifySourceEvents([ev.id]).catch(() => false)]);
      if (srcOk && evAlive) markVerified(ev.id);
    }
  }
  if (digestCandidates.length) {
    const recent = await opts.assistantLedger.recentDigests({ limit: 200, includeNoise: true }).catch(() => ({ items: [] }));
    const byId = new Map(recent.items.map((d) => [String(d.id), d]));
    for (const dc of digestCandidates) {
      let hit = byId.get(dc.id);
      if (!hit) hit = (await opts.assistantLedger.searchDigests({ query: dc.id, limit: 20, foldShadowedNotifications: false }).catch(() => [])).find((d) => String(d.id) === dc.id);
      if (!hit || !(await srcMatchesStep(hit.appId))) continue;
      if (hit.eventIds?.length && !(await opts.assistantLedger.verifySourceEvents(hit.eventIds).catch(() => false))) continue;
      markVerified(dc.raw); if (hit.digest?.trim()) digestTexts.set(dc.raw, hit.digest.trim());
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
  return { isEvidenceReadable, readEvidenceText: (aid) => readableAssets.get(aid), digestTexts };
}

export async function runProductionHubWaveStep(opts: {
  harness: Harness; assistantLedger: AssistantLedger; uploads: KuloUploadStore;
  goalId: string; waveId: string; stepId: string; conversationId: number; source: string;
  isSourceLive?: (source: string) => boolean | Promise<boolean>; redact: (s: string) => string; ctx?: Context;
}): Promise<StepRunnerOutput> {
  const ctx = opts.ctx ?? BG;
  const [st, asst, cont, conv, handoff] = await Promise.all([
    opts.harness.snapshot(KuloStateDoc, ctx), opts.harness.snapshot(AssistantDoc, ctx),
    opts.harness.snapshot(WorkContinuityDoc, ctx), opts.harness.snapshot(GoalConvergenceDoc, ctx), opts.harness.snapshot(WorkHandoffDoc, ctx),
  ]);
  const goal = cont?.goals[opts.goalId], plan = conv?.plans[opts.goalId];
  const step = plan?.waves.find((w) => w.id === opts.waveId)?.waveSteps.find((s) => s.id === opts.stepId);
  if (!goal || !plan || !step) return { state: "failed", summary: "目标波次步骤定义不存在。" };
  const boundTid = normalizeContinuityTicketId(step.ticketId);
  if (boundTid) {
    const tk = st?.tickets?.[boundTid];
    if (!tk) return { state: "blocked", summary: `关联工单 '${boundTid}' 尚未就绪或不存在，等待真实工单执行结果。` };
    const expEpoch = step.ticketRunEpoch ?? (boundTid === normalizeContinuityTicketId(goal.ticketId) ? goal.ticketRunEpoch : undefined) ?? plan.pinnedTicketRunEpochs?.[boundTid];
    if (expEpoch !== undefined && tk.runEpoch !== expEpoch) return { state: "failed", summary: `关联工单 '${boundTid}' 执行代次已变更（期望 ${expEpoch}，实际 ${tk.runEpoch}）。` };
    if (!canAgentFollowOrControlTicketInDocs(st ?? ({} as never), asst, handoff?.grants, goal.owner, tk, goal.topicId, goal.conversationId)) return { state: "failed", summary: `负责人无权读取关联工单 '${boundTid}' 的执行结果。` };
    if (tk.status === "failed" || tk.status === "stopped" || tk.status === "closed") return { state: "failed", summary: tk.stoppedReason ?? tk.latestReport?.summary ?? `关联工单 '${boundTid}' 执行失败或已终止。` };
    if (tk.status !== "ready" || tk.latestReport?.state !== "ready") return { state: "blocked", summary: `关联工单 '${boundTid}' 当前状态为 ${tk.status}，尚无已完成报告。` };
    if (tk.finalRelay?.state === "withheld" || (tk.finalRelay && tk.finalRelay.runEpoch !== tk.runEpoch)) return { state: "blocked", summary: `关联工单 '${boundTid}' 最终回执尚未放行或代次不匹配。` };
    const tkAttIds = (tk.latestReport.attachments ?? []).map((a) => a.id), extraRefs = [...(step.evidenceIds ?? []), ...(step.assetIds ?? [])];
    const evVerifier = await buildHubWaveEvidenceVerifier({ ...opts, activeSource: opts.source, candidateIds: [`ticket:${tk.id}`, ...tkAttIds, ...extraRefs], ctx });
    const missingExtra = extraRefs.filter((r) => !evVerifier.isEvidenceReadable(r));
    if (missingExtra.length > 0) return { state: "failed", summary: `步骤 ${step.id} 附加证据不存在、不可读或超出步骤授权信息源：${missingExtra.join(", ")}`, criteria: step.requiredCriteriaIds.map((cid) => ({ id: cid, result: "unverifiable" as const, gap: `证据无效：${missingExtra.join(", ")}` })) };
    const tkVer = evaluateWorkVerification({ ticket: tk, report: tk.latestReport, authorizationCurrent: true, isEvidenceReadable: evVerifier.isEvidenceReadable, readEvidenceText: evVerifier.readEvidenceText });
    if (tkVer.verdict !== "accepted") {
      return {
        state: tkVer.verdict === "rework" ? "failed" : "blocked", summary: tkVer.summary ?? `关联工单 '${boundTid}' 未通过结构化验收（${tkVer.verdict}）。`,
        criteria: step.requiredCriteriaIds.map((cid) => ({ id: cid, result: tkVer.verdict === "rework" ? "failed" as const : "unverifiable" as const, gap: tkVer.summary })),
      };
    }
    const evIds = [`ticket:${tk.id}`, ...extraRefs, ...tkAttIds];
    return compact({ state: "ready" as const, summary: tk.latestReport.summary, deliverable: tk.latestReport.deliverable, criteria: step.requiredCriteriaIds.map((cid) => ({ id: cid, result: "passed" as const, evidenceIds: evIds })) });
  }
  const explicitRefs = [...(step.evidenceIds ?? []), ...(step.assetIds ?? [])];
  if (!explicitRefs.length) return { state: "blocked", summary: `步骤 ${step.id} 未绑定已完成工单且未提供真实持久化证据引用，保持等待核验。`, criteria: step.requiredCriteriaIds.map((cid) => ({ id: cid, result: "unverifiable" as const, gap: "缺少真实工单回执或持久化证据引用。" })) };
  const evVerifier = await buildHubWaveEvidenceVerifier({ ...opts, activeSource: opts.source, candidateIds: explicitRefs, ctx });
  const missing = explicitRefs.filter((r) => !evVerifier.isEvidenceReadable(r));
  if (missing.length > 0) return { state: "failed", summary: `步骤 ${step.id} 引用的持久化证据不存在、已删除或超出当前步骤信息源 '${opts.source}'：${missing.join(", ")}`, criteria: step.requiredCriteriaIds.map((cid) => ({ id: cid, result: "unverifiable" as const, gap: `证据不存在或无权访问：${missing.join(", ")}` })) };
  const summaries: string[] = [];
  const evOnly = explicitRefs.filter((r) => !r.startsWith("att_") && !r.startsWith("digest:") && !r.startsWith("dig-") && !r.startsWith("ticket:"));
  if (evOnly.length) for (const e of await opts.assistantLedger.readEventsByIds(evOnly, opts.redact).catch(() => [])) if ((e.appId === opts.source || e.appId.startsWith(`${opts.source}:`)) && e.body?.trim()) summaries.push(e.body.trim());
  for (const r of explicitRefs) {
    if (r.startsWith("att_")) { const txt = evVerifier.readEvidenceText(r); if (txt?.trim()) summaries.push(txt.trim()); }
    else { const dTxt = evVerifier.digestTexts.get(r); if (dTxt) summaries.push(dTxt); }
  }
  return compact({
    state: "ready" as const, summary: summaries[0]?.slice(0, 400) || `已核验步骤 ${step.id} 的真实持久化证据（${explicitRefs.join(", ")}）`,
    deliverable: summaries.join("\n\n") || undefined, criteria: step.requiredCriteriaIds.map((cid) => ({ id: cid, result: "passed" as const, evidenceIds: explicitRefs })),
  });
}

export async function verifyExternalEffectInHub(
  harness: Harness, probe: { goalId: string; waveId: string; stepId: string; externalEffectKey: string; reservedGeneration: number; reservedAuthEpoch: string }, ctx: Context = BG,
): Promise<ExternalEffectVerificationOutcome> {
  const key = probe.externalEffectKey.trim();
  if (!key) return { status: "unknown", reason: "externalEffectKey 为空" };
  const [acDoc, stDoc, contDoc, convDoc] = await Promise.all([
    harness.snapshot(ActionConfirmationsDoc, ctx), harness.snapshot(KuloStateDoc, ctx),
    harness.snapshot(WorkContinuityDoc, ctx), harness.snapshot(GoalConvergenceDoc, ctx),
  ]);
  const led = convDoc?.externalEffects?.[key], goal = contDoc?.goals?.[probe.goalId];
  const plan = convDoc?.plans?.[probe.goalId], step = plan?.waves.find((w) => w.id === probe.waveId)?.waveSteps.find((s) => s.id === probe.stepId);
  const expTopicId = led?.topicId ?? goal?.topicId, expConvId = led?.conversationId ?? goal?.conversationId;
  const expTicketId = normalizeContinuityTicketId(led?.ticketId ?? step?.ticketId ?? goal?.ticketId);
  const expTicketEpoch = led?.ticketRunEpoch ?? step?.ticketRunEpoch
    ?? (expTicketId ? ((expTicketId === normalizeContinuityTicketId(goal?.ticketId) ? goal?.ticketRunEpoch : undefined) ?? plan?.pinnedTicketRunEpochs?.[expTicketId]) : undefined);
  const boundTk = expTicketId ? stDoc?.tickets?.[expTicketId] : undefined;
  const boundTkUnsettledOrDrifted = Boolean(expTicketId && (!boundTk || boundTk.status === "running" || boundTk.status === "pausing" || boundTk.status === "queued" || !boundTk.latestReport || (expTicketEpoch !== undefined && boundTk.runEpoch !== expTicketEpoch)));
  const stripped = key.startsWith("delivery:") ? key.slice(9).trim() : key;
  for (const rk of [...new Set([key, deliveryReceiptKey(key), stripped, deliveryReceiptKey(stripped)].filter(Boolean))]) {
    const dr = await harness.snapshot(DeliveryReceiptDoc, rk, ctx);
    if (!dr || dr.phase === "empty" || NON_EFFECT_DELIVERY_ACTIONS.has(dr.action)) continue;
    const ack = isRecord(dr.ack) ? dr.ack : {};
    if ((ack.topicId !== undefined && expTopicId !== undefined && String(ack.topicId) !== expTopicId)
        || (ack.conversationId !== undefined && expConvId !== undefined && Number(ack.conversationId) !== Number(expConvId))
        || (ack.goalId !== undefined && String(ack.goalId) !== probe.goalId)
        || (ack.waveId !== undefined && String(ack.waveId) !== probe.waveId)
        || (ack.stepId !== undefined && String(ack.stepId) !== probe.stepId)
        || (ack.reservationId !== undefined && led?.reservationId && String(ack.reservationId) !== led.reservationId)
        || (ack.goalGeneration !== undefined && Number(ack.goalGeneration) !== probe.reservedGeneration)
        || (ack.ticketId !== undefined && expTicketId !== undefined && normalizeContinuityTicketId(String(ack.ticketId)) !== expTicketId)
        || (ack.ticketRunEpoch !== undefined && expTicketEpoch !== undefined && Number(ack.ticketRunEpoch) !== expTicketEpoch)) continue;
    if (dr.phase === "admitted" || ack.delivery === "queued" || ack.status === "queued" || ack.status === "pending" || ack.pending === true) {
      return { status: "unknown", reason: `交付回执 ${key} 处于未完成排队/未决态` };
    }
    if (dr.phase === "complete") {
      if (ack.cancelled === true || ack.denied === true || ack.applied === false) return { status: "not_applied" };
      if (ack.ok === false) return { status: "unknown", reason: `交付回执 ${key} 未确认成功` };
      if (boundTkUnsettledOrDrifted && !(ack.ticketId === expTicketId && ack.ticketRunEpoch === expTicketEpoch)) {
        return { status: "unknown", reason: `关联工单 '${expTicketId}' 仍在运行无报告或执行代次已变更，拒绝凭非绑定回执确认生效` };
      }
      return { status: "applied", summary: `已从 DeliveryReceiptDoc (${dr.action}) 核实外部动作 ${key} 已完成` };
    }
  }
  const matchedConf: PendingActionConfirmation | undefined = [...Object.values(acDoc?.byId ?? {}), ...Object.values(acDoc?.byCardId ?? {})].find((r) => {
    if (!r || (expConvId !== undefined && Number(r.conversationId) !== Number(expConvId))) return false;
    if (r.payload.kind === "staged_apply" && expTicketId && normalizeContinuityTicketId(r.payload.ticketId) !== expTicketId) return false;
    return r.id === key || r.cardId === key || r.fingerprint === key
      || (r.payload.kind === "staged_apply" && r.payload.commandId === key) || (r.payload.kind === "host_action" && r.payload.requestId === key);
  });
  if (matchedConf) {
    const eff = effectiveConfirmationEffect(matchedConf);
    if (eff === "confirmed" && matchedConf.status === "approved") return { status: "applied", summary: `已从 ActionConfirmationsDoc 核实确认动作 ${matchedConf.id} 已完成` };
    if (matchedConf.status === "denied" || eff === "failed_pre_dispatch" || ((matchedConf.status === "pending" || matchedConf.status === "pending_orchestrator") && eff === "none")) return { status: "not_applied" };
    return { status: "unknown", reason: matchedConf.lastError ?? `确认动作 ${matchedConf.id} 处于 ${eff} 未决态` };
  }
  for (const tk of Object.values(stDoc?.tickets ?? {}).filter((t) => Boolean(t && (expTicketId ? t.id === expTicketId : (t.commandId === key || key.startsWith(`ticket:${t.id}:`)))))) {
    if (expTicketEpoch !== undefined && tk.runEpoch !== expTicketEpoch) continue;
    if (tk.workspaceStaging?.appliedAt && (tk.workspaceStaging.appliedDigest === key || key === `ticket:${tk.id}:staged_apply`)) return { status: "applied", summary: `已核实工单 ${tk.id} 暂存修改已合并落盘` };
    const hitAction = tk.outwardActions?.find((a) => a.label === key || `ticket:${tk.id}:${a.kind}:${a.label}` === key || `${tk.id}:${a.label}` === key);
    if (hitAction) {
      if (tk.status === "running" || tk.status === "pausing" || tk.status === "queued" || !tk.latestReport || tk.externalExecution?.uncertainReason) return { status: "unknown", reason: `关联工单 ${tk.id} 仍在运行或终态未决` };
      return { status: "applied", summary: `已核实工单 ${tk.id} 外部动作回执 (${hitAction.kind}:${hitAction.label})` };
    }
  }
  return { status: "unknown", reason: `未找到外部动作 '${key}' 的持久化回执，Fail-Closed 拒绝盲目重放` };
}

export function buildUnifiedMarkdownDiff(previous: string, next: string, fileLabel = "relationship.md"): string {
  const oldLines = previous.replace(/\r\n?/g, "\n").split("\n"), newLines = next.replace(/\r\n?/g, "\n").split("\n");
  const out = [`--- a/${fileLabel}`, `+++ b/${fileLabel}`, `@@ -1,${oldLines.length} +1,${newLines.length} @@`], oldSet = new Set(oldLines), newSet = new Set(newLines);
  for (const l of oldLines) if (!newSet.has(l)) out.push(`-${l}`);
  for (const l of newLines) out.push(oldSet.has(l) ? ` ${l}` : `+${l}`);
  return out.join("\n");
}

export interface ProposeRelationshipEvolutionInput {
  conversationId: number; proposedByEntryId?: number; topicId?: string; currentContent: string; expectedSha256: string | null;
  directoryRevision: number; facts: readonly RelationshipFactInput[]; proposedContent?: string; summary: string; stateDir?: string; now?: number;
}

export async function proposeRelationshipEvolutionInTx(tx: Tx, input: ProposeRelationshipEvolutionInput): Promise<RelationshipEvolutionProposal> {
  const [doc, personalDoc] = await Promise.all([tx.doc(GoalConvergenceDoc), tx.doc(PersonalityDoc)]);
  ensureGoalConvergenceState(doc);
  const forgotten = forgottenForScope(personalDoc, null, "relationship");
  const validFacts = input.facts.filter((f) =>
    f.epistemic === "confirmed" && !f.privateHealth && (!f.sourceKind || f.sourceKind === "user_entry" || f.sourceKind === "hub_grant")
    && Boolean(f.text.trim() && isSafeMemoryText(f.text.trim()) && !PSYCH_EVAL_RE.test(f.text) && !findMatchingForgottenTerm(f.text, forgotten)));
  if (!validFacts.length) throw new KuloHttpError(400, "no_confirmed_relationship_facts", "仅允许基于长期已确认（confirmed）且非隐私/未遗忘的事实生成演进提案。");
  const baseClean = isUneditedIdentityPlaceholder("relationship.md", input.currentContent) ? "" : input.currentContent.trimEnd();
  const synthesized = input.proposedContent !== undefined ? input.proposedContent : [baseClean, ...validFacts.map((f) => `- ${f.text.trim()}`).filter((l) => !baseClean.includes(l))].filter(Boolean).join("\n") + "\n";
  if (!isSafeMemoryText(synthesized) || PSYCH_EVAL_RE.test(synthesized)) throw new KuloHttpError(400, "unsafe_relationship_proposal", "协作关系提案包含敏感信息或禁止的人格心理评价。");
  const stripped = forgotten.length ? stripAllForgottenTermsFromMarkdown(synthesized, forgotten).content : synthesized;
  const antiWipe = checkRelationshipAntiWipe(baseClean, stripped);
  if (antiWipe.blocked) throw new KuloHttpError(409, "relationship_anti_wipe_blocked", antiWipe.reason ?? "拒绝大幅删减原协作关系文档。");
  if (stripped === input.currentContent) throw new KuloHttpError(400, "relationship_unchanged", "演进提案与当前文档无实质差异。");
  const summary = reqContinuityText(input.summary, "summary", 500), now = input.now ?? Date.now(), id = continuityUid("relprop");
  const latestEid = input.conversationId > 0 && typeof tx.latestEntryId === "function" ? Number((await tx.latestEntryId(input.conversationId as ConversationId).catch(() => 0)) ?? 0) : 0;
  const proposedByEntryId = input.proposedByEntryId ?? latestEid, minConfirmEntryId = Math.max(proposedByEntryId, latestEid), unifiedDiff = buildUnifiedMarkdownDiff(input.currentContent, stripped);
  const proposal: RelationshipEvolutionProposal = {
    id, conversationId: input.conversationId, topicId: input.topicId?.trim() || "root", status: "pending_confirmation",
    proposedByEntryId, minConfirmEntryId, expectedSha256: input.expectedSha256, expectedRelationshipSha256: input.expectedSha256,
    directoryRevision: input.directoryRevision, baseContent: input.currentContent, proposedContent: stripped,
    unifiedDiff, summary, confirmedFactRefs: validFacts.map((f, idx) => f.id?.trim() || `fact-${idx + 1}`),
    payloadHash: sha256Hex(unifiedDiff), confirmToken: continuityUid("reltok"), createdAt: now, updatedAt: now,
  };
  doc.relationshipProposals[id] = proposal; bumpEpochInMemory(doc); return clone(proposal);
}

export async function applyConfirmedRelationshipEvolution(
  harness: Harness, identityFiles: KuloIdentityFiles,
  input: { proposalId: string; conversationId: number; confirmedByEntryId: number; expectedPayloadHash?: string; confirmToken?: string; stateDir?: string; now?: number },
  ctx: Context = BG,
): Promise<{ proposal: RelationshipEvolutionProposal; saved: IdentitySaved }> {
  const now = input.now ?? Date.now(), liveDisk = await identityFiles.read("relationship.md");
  const locked = await harness.commit(async (tx) => {
    const verified = await verifyForegroundUserEntryInTx(tx, input.conversationId, input.confirmedByEntryId, "确认应用 relationship.md 演进提案");
    const [doc, personalDoc] = await Promise.all([tx.doc(GoalConvergenceDoc), tx.doc(PersonalityDoc)]);
    ensureGoalConvergenceState(doc);
    const prop = doc.relationshipProposals[input.proposalId];
    if (!prop) throw new KuloHttpError(404, "relationship_proposal_not_found", "演进提案不存在。");
    if (prop.status !== "pending_confirmation" || !prop.confirmToken) throw new KuloHttpError(409, "relationship_proposal_settled", "该演进提案已处理或一次性确认凭据已消费，不可重复应用。");
    if (prop.conversationId !== input.conversationId) throw scheduleAuthorityDenied("禁止跨会话确认协作关系演进提案。");
    if (input.confirmedByEntryId <= (prop.minConfirmEntryId ?? prop.proposedByEntryId ?? 0)) throw scheduleAuthorityDenied("协作关系演进提案必须由提案展示之后的新一轮前台用户消息确认，严禁同回合自提自批。");
    if (!hasExplicitRelationshipApprovalIntent(verified.text, prop.id, prop.confirmToken)) throw scheduleAuthorityDenied("用户消息未包含明确的协作关系修改批准意图，拒绝改写 relationship.md。");
    assertRelationshipProposalTargetMatches(verified.text, prop, doc.relationshipProposals);
    const prevConsumedFor = doc.consumedRelationshipConfirmEntries?.[String(input.confirmedByEntryId)];
    if (prevConsumedFor && prevConsumedFor !== prop.id) throw scheduleAuthorityDenied("单条确认消息仅能绑定消费一项协作关系演进提案，禁止复用同一消息批量应用其他提案。");
    if (!input.confirmToken?.trim() || !input.expectedPayloadHash?.trim()) throw new KuloHttpError(403, "relationship_confirm_credentials_required", "确认应用协作关系演进提案必须提供非空的一次性 confirmToken 与 expectedPayloadHash。");
    const recomputedDiff = buildUnifiedMarkdownDiff(prop.baseContent, prop.proposedContent);
    if (recomputedDiff !== prop.unifiedDiff || sha256Hex(recomputedDiff) !== prop.payloadHash || input.expectedPayloadHash.trim() !== prop.payloadHash || input.confirmToken.trim() !== prop.confirmToken) {
      throw new KuloHttpError(409, "relationship_proposal_tampered", "提案内容、确认凭据或版本摘要已被篡改，拒绝写入 relationship.md。");
    }
    const expSha = prop.expectedRelationshipSha256 !== undefined ? prop.expectedRelationshipSha256 : prop.expectedSha256;
    if (liveDisk.version.sha256 !== expSha) throw new KuloHttpError(409, "relationship_version_conflict", "磁盘 relationship.md 当前内容已变化（SHA-256 不匹配），请基于最新版本重新生成提案。");
    if (findMatchingForgottenTerm(prop.proposedContent, forgottenForScope(personalDoc, null, "relationship"))) throw new KuloHttpError(409, "forgotten_term_conflict", "提案包含用户已撤销遗忘的词条，拒绝写入 relationship.md。");
    return clone(prop);
  }, ctx);
  const expected: IdentityVersion = { directoryRevision: locked.directoryRevision, sha256: locked.expectedRelationshipSha256 ?? locked.expectedSha256 };
  const saved = await identityFiles.saveRelationship({ expected, content: locked.proposedContent, summary: locked.summary });
  const settled = await harness.commit(async (tx) => {
    const [doc, personalDoc] = await Promise.all([tx.doc(GoalConvergenceDoc), tx.doc(PersonalityDoc)]);
    ensureGoalConvergenceState(doc);
    const live = doc.relationshipProposals[locked.id]!;
    delete live.confirmToken;
    doc.consumedRelationshipConfirmEntries ??= {};
    doc.consumedRelationshipConfirmEntries[String(input.confirmedByEntryId)] = live.id;
    Object.assign(live, { status: "applied" as const, confirmedByEntryId: input.confirmedByEntryId, appliedAt: now, updatedAt: now });
    if (!saved.unchanged) personalDoc.relationshipStatus.lastUpdatedAt = now;
    bumpEpochInMemory(doc); return clone(live);
  }, ctx);
  await syncContinuityHighwaterAfterCommit(harness, input.stateDir, now, ctx);
  return { proposal: settled, saved };
}

export async function auditConvergenceInvariantsInTx(tx: Tx): Promise<string[]> {
  const [doc, continuityDoc] = await Promise.all([tx.doc(GoalConvergenceDoc), tx.doc(WorkContinuityDoc)]);
  ensureGoalConvergenceState(doc); ensureWorkContinuityState(continuityDoc);
  const violations: string[] = [];
  for (const plan of Object.values(doc.plans)) {
    const goal = continuityDoc.goals[plan.goalId], planFrozen = Boolean(plan.backupFrozen || plan.pauseReason === BACKUP_RESTORE_PAUSE_REASON);
    if (plan.status === "completed" && plan.waves.some((w) => w.status !== "completed")) violations.push(`plan:${plan.goalId}:incomplete_waves`);
    if (goal?.status === "completed" && plan.status !== "completed") violations.push(`goal:${plan.goalId}:premature_completion`);
    if (plan.circuitBreaker?.triggered && goal && goal.status !== "blocked" && goal.status !== "cancelled") violations.push(`goal:${plan.goalId}:breaker_status_desync`);
    for (const w of plan.waves) {
      if (w.status === "completed" && w.waveSteps.some((s) => s.required && (s.status !== "accepted" || s.latestReceipt?.verdict !== "accepted"))) violations.push(`wave:${plan.goalId}:${w.id}:barrier_violated`);
      if ((w.status === "running" || w.status === "completed") && w.dependsOn.some((d) => plan.waves.find((x) => x.id === d)?.status !== "completed")) violations.push(`wave:${plan.goalId}:${w.id}:dependency_violated`);
      for (const s of w.waveSteps) {
        const isStepSrcOk = (src: string) => plan.authorizedSources.includes(src) && (src === s.primarySource || s.authorizedFallbackSources.includes(src));
        if (!isStepSrcOk(s.activeSource) || s.triedSources.some((src) => !isStepSrcOk(src))) violations.push(`step:${plan.goalId}:${s.id}:unauthorized_source`);
        if (s.reworkCount + s.recoveryCount > MAX_STEP_AUTO_RETRIES) violations.push(`step:${plan.goalId}:${s.id}:retry_budget_exceeded`);
        if (planFrozen && (s.status === "pending" || s.status === "rework_pending" || s.status === "in_flight")) violations.push(`step:${plan.goalId}:${s.id}:unfrozen_after_backup_restore`);
      }
    }
  }
  for (const p of Object.values(doc.relationshipProposals)) {
    if (p.status === "applied" && (!p.confirmedByEntryId || p.confirmedByEntryId <= (p.minConfirmEntryId ?? 0))) violations.push(`relProposal:${p.id}:unconfirmed_apply`);
  }
  return violations;
}
