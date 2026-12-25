import { createHash } from "node:crypto";
import path from "node:path";
import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import { defineDoc, UserEntry, type EntryId, type Harness, type JsonObject, type Tx } from "@earendil-works/pi-durable";
import type * as P from "@kulo/protocol";
import type { ChatAttachment, IdentitySaved, IdentityVersion, VerificationReceipt } from "@kulo/protocol";
import { AssistantDoc, isAssistantAppActive } from "./assistant-state.js";
import { canonicalFingerprint } from "./capability-helpers.js";
import { KuloHttpError } from "./core/errors.js";
import { readJsonFile, writeJsonFileAtomic } from "./core/json-store.js";
import { compact, isRecord } from "./core/validation.js";
import { isUneditedIdentityPlaceholder, type KuloIdentityFiles } from "./identity-files.js";
import { isSafeMemoryText } from "./memory-helpers.js";
import { checkRelationshipAntiWipe, findMatchingForgottenTerm, PersonalityDoc, stripAllForgottenTermsFromMarkdown } from "./personality.js";
import { forgottenForScope } from "./personality-doc.js";
import { admitProactiveDeliveryInTx, allocateProactiveGenerationInTx, type ProactiveDeliveryRecord } from "./proactive-delivery.js";
import { computeWorkTargetAuthEpoch, extractUserEntryPlainText, isAutomaticScheduleTurnEntry, scheduleAuthorityDenied } from "./schedule-authority.js";
import { KuloStateDoc } from "./state.js";
import { BuiltinMemoryDoc } from "./summary-source-doc.js";
import { KuloUserEntry } from "./ui-cards.js";
import { advanceCheckBackGenerationInDoc, appendGoalCheckpointInDoc, assertGoalAuthorityCurrent, cleanContinuityRefs, cloneContinuity as clone, continuityUid, ensureWorkContinuityState, MAX_CHECKPOINT_SUMMARY_CHARS, redactContinuitySummary, reqContinuityText, validateGoalCheckpoint, WorkContinuityDoc, type GoalRecord, type WorkContinuityDurableState } from "./work-continuity-doc.js";
import { ensureWorkHandoffState, WorkHandoffDoc } from "./work-handoff.js";
import { assertAuthorizationCapableSource, computeDeliverableRevision, detectUntrustedDelegationInjection, evaluateWorkVerification, formatBoundEvidenceRef, sanitizeUntrustedDeliverableText, type RequiredVerificationCriterionInput, type VerificationContentSourceKind } from "./work-verification.js";

export const CONTINUITY_HIGHWATER_FILENAME = "continuity-highwater.json" as const;
export const BACKUP_RESTORE_PAUSE_REASON = "检测到旧备份恢复，已冻结历史自动任务，请重新确认授权" as const;
export const MAX_STEP_AUTO_RETRIES = 1, NO_PROGRESS_CIRCUIT_BREAKER_THRESHOLD = 2;
export type GoalWaveStepStatus = "pending" | "in_flight" | "rework_pending" | "reconcile_required" | "accepted" | "failed" | "blocked" | "paused";
export type GoalWaveStatus = "pending" | "running" | "paused" | "blocked" | "completed";
export type GoalWavePlanStatus = "active" | "paused" | "blocked" | "completed" | "cancelled";
export type CircuitBreakerTriggerKind = "consecutive_no_progress" | "chain_retry_exhausted" | "auth_expired" | "unknown_external_effect";
export interface InFlightWaveStep { reservationId: string; reservedGeneration: number; reservedAuthEpoch: string; activeSource: string; attemptNumber: number; externalEffectKey?: string; effectVerified?: boolean; reservedAt: number }
export interface GoalWaveStep { id: string; title: string; required: boolean; primarySource: string; authorizedFallbackSources: string[]; activeSource: string; triedSources: string[]; acceptanceText?: string; requiredCriteriaIds: string[]; externalEffectKey?: string; status: GoalWaveStepStatus; attemptCount: number; reworkCount: number; recoveryCount: number; inFlight?: InFlightWaveStep; latestReceipt?: VerificationReceipt; deliverableRevision?: string; assetId?: string; checkpointSummary?: string; verifiedEvidenceRefs: string[]; lastError?: string }
export interface GoalWave { id: string; index: number; title: string; dependsOn: string[]; status: GoalWaveStatus; waveSteps: GoalWaveStep[] }
export interface GoalCircuitBreakerState { triggered: true; triggerKind: CircuitBreakerTriggerKind; reason: string; waveId: string; stepId: string; missingPrerequisite: string; consecutiveNoProgress: number; triggeredAt: number; notifiedOnce: true; blockedDeliveryKey: string }
export interface GoalProgressSnapshot { passedRequiredCriteria: string[]; verifiedEvidenceKeys: string[]; verifiedDeliverableFingerprints: string[]; activeBlockers: string[] }
export interface GoalWavePlan { goalId: string; planRevision: number; authorizedSources: string[]; currentWaveIndex: number; waves: GoalWave[]; status: GoalWavePlanStatus; pauseReason?: string; circuitBreakerReason?: string; circuitBreaker?: GoalCircuitBreakerState; progressSnapshot: GoalProgressSnapshot; reconfirmedByEntryId?: number; createdAt: number; updatedAt: number }
export interface RelationshipFactInput { id?: string; text: string; epistemic: "confirmed" | "inferred"; sourceKind?: VerificationContentSourceKind; privateHealth?: boolean }
export interface RelationshipEvolutionProposal { id: string; conversationId: number; topicId: string; status: "pending_confirmation" | "applied" | "rejected"; expectedSha256: string | null; directoryRevision: number; baseContent: string; proposedContent: string; unifiedDiff: string; summary: string; confirmedFactRefs: string[]; payloadHash: string; confirmedByEntryId?: number; appliedAt?: number; createdAt: number; updatedAt: number }
export interface ContinuityHighwaterBeacon { maxEpoch: number; lastStateDigest: string; updatedAt?: number }
export interface GoalConvergenceDurableState { revision: number; committedEpoch: number; backupFrozen?: boolean; backupFreezeReason?: string; unverifiedReplica?: boolean; plans: Record<string, GoalWavePlan>; relationshipProposals: Record<string, RelationshipEvolutionProposal> }
export const GoalConvergenceDoc = defineDoc<GoalConvergenceDurableState & JsonObject>({
  kind: "kulo.goal_convergence", version: 1, scope: "session", checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 16,
  initial: () => ({ revision: 0, committedEpoch: 0, plans: {}, relationshipProposals: {} }) as unknown as GoalConvergenceDurableState & JsonObject,
});

const sha256Hex = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const REJECT_CONFIRM_RE = /^(?:拒绝|不同意|不确认|取消|不要|别改|算了|暂不|no\b|reject\b|cancel\b|decline\b)/iu;
const PSYCH_EVAL_RE = /(?:依恋类型|人格障碍|心理画像|自恋型|讨好型人格|焦虑型依恋|精神分析|neurotic|narcissis|attachment\s+style)/iu;
const mkStepAttachment = (assetId: string, stepId: string, size = 1): ChatAttachment => ({ id: assetId, name: `${stepId}.md`, mimeType: "text/markdown", size, kind: "file", url: `/api/uploads/${assetId}` });

export function ensureGoalConvergenceState(doc: GoalConvergenceDurableState): void {
  if (typeof doc.revision !== "number" || !Number.isFinite(doc.revision) || doc.revision < 0) doc.revision = 0;
  if (typeof doc.committedEpoch !== "number" || !Number.isFinite(doc.committedEpoch) || doc.committedEpoch < 0) doc.committedEpoch = 0;
  if (!isRecord(doc.plans)) doc.plans = {};
  if (!isRecord(doc.relationshipProposals)) doc.relationshipProposals = {};
}
export const computeGoalConvergenceDigest = (doc: Readonly<GoalConvergenceDurableState>): string => canonicalFingerprint({
  committedEpoch: doc.committedEpoch, revision: doc.revision, backupFrozen: Boolean(doc.backupFrozen),
  plans: Object.keys(doc.plans).sort().map((gid) => ({ gid, rev: doc.plans[gid]!.planRevision, st: doc.plans[gid]!.status, w: doc.plans[gid]!.currentWaveIndex, steps: doc.plans[gid]!.waves.flatMap((w) => w.waveSteps.map((s) => `${w.id}:${s.id}:${s.status}:${s.attemptCount}`)) })),
});
export function readContinuityHighwater(stateDir: string): ContinuityHighwaterBeacon & { corrupted?: boolean } {
  const raw = readJsonFile<unknown>(path.join(stateDir, CONTINUITY_HIGHWATER_FILENAME), { fallback: { maxEpoch: 0, lastStateDigest: "" }, noFollow: true, onCorrupt: () => ({ maxEpoch: Number.MAX_SAFE_INTEGER, lastStateDigest: "corrupted", corrupted: true }) });
  if (!isRecord(raw) || typeof raw.maxEpoch !== "number" || !Number.isFinite(raw.maxEpoch) || raw.maxEpoch < 0) return { maxEpoch: Number.MAX_SAFE_INTEGER, lastStateDigest: "corrupted", corrupted: true };
  return compact({ maxEpoch: raw.maxEpoch, lastStateDigest: typeof raw.lastStateDigest === "string" ? raw.lastStateDigest : "", updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : undefined, corrupted: raw.corrupted === true ? true : undefined });
}
export function advanceContinuityHighwater(stateDir: string, committedEpoch: number, lastStateDigest: string, now = Date.now()): ContinuityHighwaterBeacon {
  const prev = readContinuityHighwater(stateDir);
  if (prev.corrupted) return prev;
  const next: ContinuityHighwaterBeacon = { maxEpoch: Math.max(prev.maxEpoch, committedEpoch), lastStateDigest: committedEpoch >= prev.maxEpoch ? lastStateDigest : prev.lastStateDigest, updatedAt: now };
  writeJsonFileAtomic(path.join(stateDir, CONTINUITY_HIGHWATER_FILENAME), next); return next;
}
function bumpEpoch(doc: GoalConvergenceDurableState, stateDir?: string, now = Date.now()): void {
  doc.revision += 1; doc.committedEpoch += 1; if (stateDir) advanceContinuityHighwater(stateDir, doc.committedEpoch, computeGoalConvergenceDigest(doc), now);
}
function assertAuthorizedSource(source: string, authorizedSources: readonly string[], label = "信息源"): string {
  const clean = reqContinuityText(source, label, 160);
  if (!authorizedSources.includes(clean)) throw new KuloHttpError(403, "unauthorized_source_expansion", `${label} '${clean}' 超出原始授权域，严禁静默扩权。`);
  return clean;
}
const isPlanBackupFrozen = (doc: Readonly<GoalConvergenceDurableState>, plan: Readonly<GoalWavePlan>, memReplica?: string): boolean =>
  Boolean(plan.pauseReason === BACKUP_RESTORE_PAUSE_REASON || (doc.backupFrozen && !plan.reconfirmedByEntryId) || doc.unverifiedReplica || memReplica);
async function loadConvergenceDocsInTx(tx: Tx) {
  const [doc, continuityDoc] = await Promise.all([tx.doc(GoalConvergenceDoc), tx.doc(WorkContinuityDoc)]);
  ensureGoalConvergenceState(doc); ensureWorkContinuityState(continuityDoc); return { doc, continuityDoc };
}
function pauseOpenCheckBacksInDoc(continuityDoc: WorkContinuityDurableState, reason: string, now: number, goalId?: string): string[] {
  const pausedIds: string[] = [];
  for (const cb of Object.values(continuityDoc.checkBacks)) if ((!goalId || cb.goalId === goalId) && (cb.status === "pending" || cb.status === "claimed")) {
    cb.status = "paused"; cb.pauseReason = reason; delete cb.pendingExecution; advanceCheckBackGenerationInDoc(continuityDoc, cb); cb.revision += 1; cb.updatedAt = now; pausedIds.push(cb.id);
  }
  return pausedIds;
}
async function isLiveGoalAuthValidInTx(tx: Tx, goal: Readonly<GoalRecord>, activeSource?: string): Promise<boolean> {
  const [stateDoc, asstDoc, handoffDoc] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(WorkHandoffDoc)]);
  ensureWorkHandoffState(handoffDoc);
  const tp = goal.topicId === "root" ? stateDoc.topics?.root : stateDoc.topics?.[goal.topicId], app = activeSource?.split(":")[0]?.trim();
  if (tp && (tp.deletedAt !== undefined || tp.archived || tp.archivedFromRoot || Number(tp.conversationId) !== goal.conversationId)) return false;
  if (activeSource && (app === "lark" || app === "spark" || app === "apple-health") && (!isAssistantAppActive(asstDoc, app === "spark" ? "spark" : activeSource) || asstDoc.mutedApps?.includes(activeSource))) return false;
  if (!goal.authEpoch.startsWith("wa1:")) return true;
  const grant = handoffDoc.grants[`goal:${goal.id}`] ?? handoffDoc.grants[goal.id], gens = grant ? [goal.generation] : [...new Set([goal.generation, 1])];
  return gens.some((gen) => goal.authEpoch === computeWorkTargetAuthEpoch(stateDoc, asstDoc, { targetKey: grant?.targetKey ?? `goal:${goal.id}`, topicId: grant?.topicId ?? goal.topicId, projectId: grant?.projectId !== undefined ? grant.projectId : goal.projectId, ownerId: goal.owner, generation: gen }));
}
async function verifyForegroundUserEntryInTx(tx: Tx, conversationId: number | undefined, entryId: number | undefined, actionLabel: string): Promise<{ conversationId: number; text: string }> {
  if (!Number.isSafeInteger(entryId) || (entryId ?? 0) <= 0) throw scheduleAuthorityDenied(`${actionLabel}必须绑定真实前台用户消息条目凭据。`);
  const entry = await tx.entry(entryId as EntryId);
  if (!entry || (conversationId !== undefined && Number(entry.conversationId) !== conversationId) || !(KuloUserEntry.is(entry) || UserEntry.is(entry)) || isAutomaticScheduleTurnEntry(entry)) throw scheduleAuthorityDenied(`${actionLabel}关联的消息条目不存在、跨会话或并非真实前台用户消息。`);
  const text = extractUserEntryPlainText(entry).trim();
  if (!text || REJECT_CONFIRM_RE.test(text)) throw scheduleAuthorityDenied(`${actionLabel}缺少明确的用户前台确认指令。`);
  return { conversationId: Number(entry.conversationId), text };
}
function locateWaveAndStep(plan: GoalWavePlan, waveId: string, stepId: string): { wave: GoalWave; step: GoalWaveStep } {
  const wave = plan.waves.find((w) => w.id === waveId), step = wave?.waveSteps.find((s) => s.id === stepId);
  if (!wave || !step) throw new KuloHttpError(404, "wave_step_not_found", `未找到目标波次步骤 ${waveId}/${stepId}。`);
  return { wave, step };
}
function evaluateWaveBarrier(plan: GoalWavePlan, wave: GoalWave): { waveCompleted: boolean; goalCompleted: boolean } {
  if (!wave.waveSteps.every((s) => !s.required ? (s.status === "accepted" || s.status === "failed") : (s.status === "accepted" && s.latestReceipt?.verdict === "accepted"))) return { waveCompleted: false, goalCompleted: false };
  wave.status = "completed"; const nextIdx = plan.waves.findIndex((w) => w.status !== "completed");
  plan.currentWaveIndex = nextIdx >= 0 ? nextIdx : plan.waves.length - 1; if (nextIdx === -1) plan.status = "completed";
  return { waveCompleted: true, goalCompleted: nextIdx === -1 };
}

export interface CreateGoalWavePlanInput { goalId: string; authorizedSources: readonly string[]; sourceKind?: VerificationContentSourceKind; stateDir?: string; now?: number; waves: ReadonlyArray<{ id?: string; title?: string; dependsOn?: readonly string[]; waveSteps: ReadonlyArray<{ id?: string; title: string; required?: boolean; primarySource: string; authorizedFallbackSources?: readonly string[]; acceptanceText?: string; requiredCriteriaIds?: readonly string[]; externalEffectKey?: string }> }> }
export async function createGoalWavePlanInTx(tx: Tx, input: CreateGoalWavePlanInput): Promise<GoalWavePlan> {
  assertAuthorizationCapableSource(input.sourceKind ?? "user_entry", "创建多波次目标收敛计划");
  const { doc, continuityDoc } = await loadConvergenceDocsInTx(tx), goal = continuityDoc.goals[input.goalId];
  if (!goal) throw new KuloHttpError(404, "goal_not_found", "目标记录不存在。");
  if (goal.status === "cancelled" || goal.status === "completed") throw new KuloHttpError(409, "goal_inactive", "已结束或已取消的 Goal 不可挂载波次计划。");
  const authorizedSources = cleanContinuityRefs(input.authorizedSources);
  if (!authorizedSources.length || !input.waves.length) throw new KuloHttpError(400, "invalid_wave_plan", "波次计划必须声明授权信息源与至少 1 个波次。");
  const now = input.now ?? Date.now(), waveIds = new Set<string>();
  const waves: GoalWave[] = input.waves.map((w, idx) => {
    const id = w.id?.trim() || `wave-${idx + 1}`;
    if (waveIds.has(id) || !w.waveSteps.length) throw new KuloHttpError(400, "invalid_wave_plan", `波次定义无效或重复: ${id}`);
    waveIds.add(id);
    const dependsOn = w.dependsOn !== undefined ? cleanContinuityRefs(w.dependsOn) : (idx > 0 ? [input.waves[idx - 1]?.id?.trim() || `wave-${idx}`] : []);
    if (dependsOn.some((dep) => !waveIds.has(dep) || dep === id)) throw new KuloHttpError(400, "invalid_wave_plan", `波次 ${id} 存在非法或成环依赖。`);
    const stepIds = new Set<string>();
    const waveSteps: GoalWaveStep[] = w.waveSteps.map((s, sIdx) => {
      const sid = s.id?.trim() || `${id}-step-${sIdx + 1}`;
      if (stepIds.has(sid)) throw new KuloHttpError(400, "invalid_wave_plan", `重复的步骤 ID: ${sid}`);
      stepIds.add(sid);
      const primarySource = assertAuthorizedSource(s.primarySource, authorizedSources, "主信息源");
      const fallbacks = cleanContinuityRefs(s.authorizedFallbackSources).filter((f) => f !== primarySource).map((f) => assertAuthorizedSource(f, authorizedSources, "备用信息源"));
      return compact({ id: sid, title: reqContinuityText(s.title, "step.title", 200), required: s.required !== false, primarySource, authorizedFallbackSources: fallbacks, activeSource: primarySource, triedSources: [primarySource], acceptanceText: s.acceptanceText?.trim() || undefined, requiredCriteriaIds: cleanContinuityRefs(s.requiredCriteriaIds), externalEffectKey: s.externalEffectKey?.trim() || undefined, status: "pending" as const, attemptCount: 0, reworkCount: 0, recoveryCount: 0, verifiedEvidenceRefs: [] });
    });
    return { id, index: idx, title: w.title?.trim() || `Wave ${idx + 1}`, dependsOn, status: "pending", waveSteps };
  });
  const plan: GoalWavePlan = { goalId: goal.id, planRevision: (doc.plans[goal.id]?.planRevision ?? 0) + 1, authorizedSources, currentWaveIndex: 0, waves, status: "active", progressSnapshot: { passedRequiredCriteria: [], verifiedEvidenceKeys: [], verifiedDeliverableFingerprints: [], activeBlockers: [] }, createdAt: now, updatedAt: now };
  doc.plans[goal.id] = plan; bumpEpoch(doc, input.stateDir, now); return clone(plan);
}
export async function switchGoalStepFallbackSourceInTx(tx: Tx, input: { goalId: string; waveId: string; stepId: string; fallbackSource: string; sourceKind?: VerificationContentSourceKind; stateDir?: string; now?: number }): Promise<GoalWaveStep> {
  assertAuthorizationCapableSource(input.sourceKind ?? "hub_grant", "切换授权内备用信息源");
  const doc = await tx.doc(GoalConvergenceDoc); ensureGoalConvergenceState(doc);
  const plan = doc.plans[input.goalId]; if (!plan) throw new KuloHttpError(404, "wave_plan_not_found", "目标波次计划不存在。");
  const { step } = locateWaveAndStep(plan, input.waveId, input.stepId), candidate = assertAuthorizedSource(input.fallbackSource, plan.authorizedSources, "备用信息源");
  if (candidate !== step.primarySource && !step.authorizedFallbackSources.includes(candidate)) throw new KuloHttpError(403, "unauthorized_source_expansion", `步骤 '${step.id}' 未授权切换至信息源 '${candidate}'。`);
  if (step.status === "reconcile_required" || (step.inFlight?.externalEffectKey && !step.inFlight.effectVerified)) throw new KuloHttpError(409, "reconcile_required", "存在状态未明的外部写入，完成对账前严禁换源重放。");
  step.activeSource = candidate; if (!step.triedSources.includes(candidate)) step.triedSources.push(candidate);
  plan.updatedAt = input.now ?? Date.now(); bumpEpoch(doc, input.stateDir, plan.updatedAt); return clone(step);
}
export interface ReserveGoalWaveStepInput { goalId: string; waveId: string; stepId: string; actorId?: string; expectedGeneration?: number; expectedAuthEpoch?: string; externalEffectKey?: string; isRecoveryAttempt?: boolean; stateDir?: string; now?: number }
export interface ReservedGoalWaveStep { goalId: string; waveId: string; stepId: string; planRevision: number; authorizedSources: string[]; authorizedFallbackSources: string[]; requiredCriteriaIds: string[]; acceptanceText?: string; reservation: InFlightWaveStep }
export async function reserveGoalWaveStepInTx(tx: Tx, input: ReserveGoalWaveStepInput): Promise<ReservedGoalWaveStep> {
  const [{ doc, continuityDoc }, memDoc] = await Promise.all([loadConvergenceDocsInTx(tx), tx.doc(BuiltinMemoryDoc)]);
  const goal = continuityDoc.goals[input.goalId], plan = doc.plans[input.goalId];
  if (!goal || !plan) throw new KuloHttpError(404, "wave_plan_not_found", "目标或波次计划不存在。");
  if (isPlanBackupFrozen(doc, plan, memDoc.unverifiedReplica)) throw new KuloHttpError(409, "backup_restore_frozen", BACKUP_RESTORE_PAUSE_REASON);
  if (plan.circuitBreaker?.triggered || plan.status === "blocked" || goal.status === "blocked") throw new KuloHttpError(409, "circuit_breaker_open", plan.circuitBreakerReason ?? "目标已触发无进展或安全熔断，停止自动重试。");
  if (goal.status !== "active" || plan.status !== "active") throw new KuloHttpError(409, "goal_not_active", `目标状态为 ${goal.status}/${plan.status}，不可预留执行。`);
  assertGoalAuthorityCurrent(goal, { expectedGeneration: input.expectedGeneration, expectedAuthEpoch: input.expectedAuthEpoch, actorId: input.actorId ?? goal.owner });
  const { wave, step } = locateWaveAndStep(plan, input.waveId, input.stepId);
  assertAuthorizedSource(step.activeSource, plan.authorizedSources);
  if (!(await isLiveGoalAuthValidInTx(tx, goal, step.activeSource))) throw scheduleAuthorityDenied("目标关联的会话或连接器授权已失效。");
  if (plan.waves.some((w) => w.waveSteps.some((s) => s.status === "reconcile_required"))) throw new KuloHttpError(409, "reconcile_required", "存在未完成外部状态对账的步骤，禁止盲目启动或重放。");
  for (const depId of wave.dependsOn) if (plan.waves.find((w) => w.id === depId)?.status !== "completed") throw new KuloHttpError(409, "wave_prerequisite_incomplete", `前置波次 ${depId} 尚未全部满足屏障条件，禁止提前推进下一波次。`);
  if (step.status !== "pending" && step.status !== "rework_pending") throw new KuloHttpError(409, "step_not_reservable", `步骤 ${step.id} 状态为 ${step.status}，不可重复预留。`);
  if (input.isRecoveryAttempt) {
    if (step.reworkCount + step.recoveryCount >= MAX_STEP_AUTO_RETRIES) throw new KuloHttpError(409, "retry_budget_exhausted", "单委派链自动返工与恢复共享预算已耗尽，禁止跨层连乘重试。");
    step.recoveryCount += 1;
  }
  const now = input.now ?? Date.now(), attemptNumber = step.attemptCount + 1;
  const reservation: InFlightWaveStep = compact({ reservationId: continuityUid("rsv"), reservedGeneration: goal.generation, reservedAuthEpoch: goal.authEpoch, activeSource: step.activeSource, attemptNumber, externalEffectKey: input.externalEffectKey?.trim() || step.externalEffectKey, reservedAt: now });
  Object.assign(step, { attemptCount: attemptNumber, status: "in_flight" as const, inFlight: reservation });
  if (wave.status === "pending") wave.status = "running";
  plan.updatedAt = now; bumpEpoch(doc, input.stateDir, now);
  return { goalId: goal.id, waveId: wave.id, stepId: step.id, planRevision: plan.planRevision, authorizedSources: [...plan.authorizedSources], authorizedFallbackSources: [...step.authorizedFallbackSources], requiredCriteriaIds: [...step.requiredCriteriaIds], acceptanceText: step.acceptanceText, reservation: clone(reservation) };
}

export interface StepRunnerOutput { state?: "ready" | "failed" | "blocked"; summary: string; deliverable?: string; sourceUnavailable?: boolean; requestedFallbackSource?: string; effectVerified?: boolean; pendingEffects?: readonly string[]; criteria?: ReadonlyArray<{ id: string; result: P.VerificationCriterionStatus; evidenceIds?: readonly string[]; evidenceRefs?: readonly string[]; gap?: string }> }
export interface ExecuteGoalWaveStepInput { reserved: ReservedGoalWaveStep; runStep: (ctx: { source: string; attemptNumber: number; externalEffectKey?: string }) => Promise<StepRunnerOutput>; saveAsset?: (artifact: { goalId: string; waveId: string; stepId: string; content: string; filename: string; mimeType: string }) => Promise<{ assetId: string }>; redact?: (text: string) => string; now?: number }
export interface ExecutedGoalWaveStep { reserved: ReservedGoalWaveStep; usedSource: string; triedSources: string[]; state: "ready" | "failed" | "blocked"; checkpointSummary: string; deliverableText?: string; assetId?: string; effectVerified?: boolean; pendingEffects: string[]; delegationInjectionIgnored: boolean; criteria: RequiredVerificationCriterionInput[]; logicalEvidenceKeys: string[]; error?: string }
export async function executeGoalWaveStep(input: ExecuteGoalWaveStepInput): Promise<ExecutedGoalWaveStep> {
  const { reserved } = input, redact = input.redact ?? ((s: string) => s);
  let curSource = assertAuthorizedSource(reserved.reservation.activeSource, reserved.authorizedSources);
  const triedSources = [curSource], fallbackQueue = [...reserved.authorizedFallbackSources];
  const pickNextSource = (preferred?: string): string | undefined => {
    const next = preferred && !triedSources.includes(preferred) ? preferred : fallbackQueue.find((s) => !triedSources.includes(s));
    if (!next) return undefined;
    curSource = assertAuthorizedSource(next, reserved.authorizedSources, "备用信息源"); triedSources.push(curSource); return curSource;
  };
  let rawOut: StepRunnerOutput | undefined, execErr: string | undefined;
  for (;;) {
    try {
      const cand = await input.runStep({ source: curSource, attemptNumber: reserved.reservation.attemptNumber, externalEffectKey: reserved.reservation.externalEffectKey });
      if (cand.requestedFallbackSource) {
        const reqSrc = assertAuthorizedSource(cand.requestedFallbackSource, reserved.authorizedSources, "备用信息源");
        if (reqSrc !== curSource && !reserved.authorizedFallbackSources.includes(reqSrc)) throw new KuloHttpError(403, "unauthorized_source_expansion", `步骤 '${reserved.stepId}' 未获授权切换至 '${reqSrc}'。`);
      }
      if (cand.sourceUnavailable && !(reserved.reservation.externalEffectKey && cand.effectVerified !== false) && pickNextSource(cand.requestedFallbackSource)) continue;
      rawOut = cand; break;
    } catch (err) {
      if (err instanceof KuloHttpError && err.code === "unauthorized_source_expansion") throw err;
      execErr = redactContinuitySummary(redact(err instanceof Error ? err.message : String(err)), 400) || "步骤执行异常";
      if (!reserved.reservation.externalEffectKey && pickNextSource()) { execErr = undefined; continue; }
      break;
    }
  }
  const rawSummary = sanitizeUntrustedDeliverableText(redact(rawOut?.summary ?? execErr ?? "步骤执行未返回结果"));
  const rawDeliverable = rawOut?.deliverable ? sanitizeUntrustedDeliverableText(redact(rawOut.deliverable)) : undefined;
  const delegationInjectionIgnored = detectUntrustedDelegationInjection(rawOut?.summary) || detectUntrustedDelegationInjection(rawOut?.deliverable);
  const now = input.now ?? Date.now(), fullBody = rawDeliverable ?? (rawSummary.length > MAX_CHECKPOINT_SUMMARY_CHARS ? rawSummary : undefined);
  let assetId: string | undefined, deliverableText = rawDeliverable;
  if (fullBody && fullBody.length > MAX_CHECKPOINT_SUMMARY_CHARS) {
    if (!input.saveAsset) throw new KuloHttpError(400, "asset_store_required", "长文稿或大产物必须通过受限 saveAsset 钩子存入托管资产库。");
    const saved = await input.saveAsset({ goalId: reserved.goalId, waveId: reserved.waveId, stepId: reserved.stepId, content: fullBody, filename: `${reserved.stepId}-v${reserved.reservation.attemptNumber}.md`, mimeType: "text/markdown" });
    assetId = validateGoalCheckpoint({ summary: "长产物已归档", assetId: saved.assetId, at: now }).assetId;
    deliverableText = redactContinuitySummary(fullBody, 600);
  }
  const checkpointSummary = redactContinuitySummary(rawSummary, MAX_CHECKPOINT_SUMMARY_CHARS - 32) || "步骤已执行";
  validateGoalCheckpoint({ summary: checkpointSummary, assetId, at: now });
  const state: "ready" | "failed" | "blocked" = execErr ? "failed" : (rawOut?.state ?? (rawOut?.sourceUnavailable ? "blocked" : "ready"));
  const stepTicketId = `${reserved.goalId}:${reserved.waveId}:${reserved.stepId}`;
  const report: P.WorkerReportRecord = compact({ state, summary: checkpointSummary, deliverable: deliverableText, attachments: assetId ? [mkStepAttachment(assetId, reserved.stepId, fullBody?.length ?? 1)] : undefined, at: now });
  const dRev = computeDeliverableRevision({ id: stepTicketId, runEpoch: reserved.reservation.attemptNumber, latestReport: report }, report), logicalEvidenceKeys: string[] = [];
  const criteria: RequiredVerificationCriterionInput[] = (rawOut?.criteria ?? []).map((c) => {
    const bound = (c.evidenceIds ?? []).map((eid) => {
      if (c.result === "passed") logicalEvidenceKeys.push(`${reserved.waveId}:${reserved.stepId}:${c.id}:${eid}`);
      return formatBoundEvidenceRef("criterion", stepTicketId, reserved.reservation.attemptNumber, reserved.planRevision, dRev, eid);
    });
    return compact({ id: c.id, result: c.result, evidenceRefs: [...bound, ...(c.evidenceRefs ?? [])], trustLevel: "untrusted" as const, gap: c.gap });
  });
  return compact({ reserved, usedSource: curSource, triedSources, state, checkpointSummary, deliverableText, assetId, effectVerified: rawOut?.effectVerified, pendingEffects: [...(rawOut?.pendingEffects ?? [])], delegationInjectionIgnored, criteria, logicalEvidenceKeys, error: execErr });
}
export const executeGoalWaveParallel = (inputs: readonly ExecuteGoalWaveStepInput[]): Promise<ExecutedGoalWaveStep[]> => Promise.all(inputs.map((item) => executeGoalWaveStep(item)));

function evaluateStepVerificationReceipt(opts: { goal: Readonly<GoalRecord>; plan: Readonly<GoalWavePlan>; waveId: string; step: Readonly<GoalWaveStep>; attemptNumber: number; usedSource: string; state: "ready" | "failed" | "blocked"; summary: string; deliverable?: string; assetId?: string; requiredCriteria: readonly RequiredVerificationCriterionInput[]; pendingEffects: readonly string[]; isEvidenceReadable?: (idOrRef: string) => boolean; readEvidenceText?: (assetId: string) => string | undefined; now: number }): VerificationReceipt {
  const tid = `${opts.goal.id}:${opts.waveId}:${opts.step.id}`;
  const report: P.WorkerReportRecord = compact({ state: opts.state, summary: opts.summary, deliverable: opts.deliverable, attachments: opts.assetId ? [mkStepAttachment(opts.assetId, opts.step.id, opts.deliverable?.length ?? 1)] : undefined, at: opts.now });
  const ticket: P.TicketRecord = { id: tid, commandId: `wave:${tid}`, title: opts.step.title, goal: opts.goal.assistantDistillation, scope: opts.usedSource, acceptance: opts.step.acceptanceText, role: opts.goal.owner, status: opts.state === "ready" ? "ready" : "waiting", envId: "local", workspaceDir: "", workerConversationId: 0, projectRevision: opts.plan.planRevision, runEpoch: opts.attemptNumber, createdAt: opts.plan.createdAt, updatedAt: opts.now, latestReport: report, delegation: { id: `del:${tid}`, fingerprint: "wave", rootTicketId: tid, mode: "standard", reworkCount: opts.step.reworkCount, owner: { provider: "kulo" }, executor: { envId: "local", role: opts.goal.owner, bindingKey: opts.usedSource } } };
  return evaluateWorkVerification({ ticket, report, authorizationCurrent: true, isEvidenceReadable: opts.isEvidenceReadable, readEvidenceText: opts.readEvidenceText, requiredCriteria: opts.requiredCriteria, pendingEffects: opts.pendingEffects, now: opts.now });
}
function measureRealGoalProgress(plan: GoalWavePlan, wave: GoalWave, step: GoalWaveStep, receipt: VerificationReceipt, executed: Omit<ExecutedGoalWaveStep, "reserved">, isEvidenceReadable?: (idOrRef: string) => boolean): boolean {
  const snap = plan.progressSnapshot, deliverablePassed = receipt.criteria.find((c) => c.id === "deliverable_evidence")?.result === "passed";
  const substantiveIds = step.requiredCriteriaIds.length ? new Set(step.requiredCriteriaIds) : new Set(["deliverable_evidence", "acceptance_criteria"]);
  let hasProgress = false;
  for (const c of receipt.criteria) {
    const key = `${wave.id}:${step.id}:${c.id}`;
    if (substantiveIds.has(c.id) && c.result === "passed" && !snap.passedRequiredCriteria.includes(key)) { snap.passedRequiredCriteria.push(key); hasProgress = true; }
  }
  for (const evKey of executed.logicalEvidenceKeys) if ((!isEvidenceReadable || isEvidenceReadable(evKey)) && !snap.verifiedEvidenceKeys.includes(evKey)) { snap.verifiedEvidenceKeys.push(evKey); hasProgress = true; }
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
async function tripCircuitBreakerInTx(tx: Tx, goal: GoalRecord, plan: GoalWavePlan, wave: GoalWave, step: GoalWaveStep, info: { kind: CircuitBreakerTriggerKind; missing: string; stepStatus: GoalWaveStepStatus; now: number }): Promise<ProactiveDeliveryRecord | undefined> {
  const reason = `双层熔断已触发（停在波次 ${wave.id} / 步骤 ${step.id}）：缺少前提 — ${info.missing}`;
  step.status = info.stepStatus; wave.status = "blocked"; plan.status = "blocked"; plan.circuitBreakerReason = reason;
  const continuityDoc = await tx.doc(WorkContinuityDoc), prevNoProg = goal.consecutiveNoProgress;
  pauseOpenCheckBacksInDoc(continuityDoc, reason, info.now, goal.id);
  appendGoalCheckpointInDoc(continuityDoc, { goalId: goal.id, summary: redactContinuitySummary(reason, MAX_CHECKPOINT_SUMMARY_CHARS - 16), madeProgress: true, status: "blocked", now: info.now });
  goal.consecutiveNoProgress = prevNoProg; goal.status = "blocked";
  if (plan.circuitBreaker?.notifiedOnce) return undefined;
  const wakeId = `goal-cb:${goal.id}:p${plan.planRevision}`;
  const delivery = await admitProactiveDeliveryInTx(tx, { wakeId, target: goal.topicId, conversationId: goal.conversationId, generation: await allocateProactiveGenerationInTx(tx, wakeId, goal.topicId), track: "requested", situationId: wakeId, situationKey: `goal-cb:${goal.id}`, sourceApp: "kulo:goal-convergence", sourceLabel: "Kulo", title: `目标受阻需确认：${goal.assistantDistillation.slice(0, 80)}`, summary: reason, preExistingOwed: true, ruleIds: [], requestId: `kulo:goal-cb:${goal.id}:${plan.planRevision}`, reviewOutcome: "blocked", disposition: "deliver", deliveryStatus: "owed", outcomeReason: info.kind, createdAt: info.now, updatedAt: info.now });
  plan.circuitBreaker = { triggered: true, triggerKind: info.kind, reason, waveId: wave.id, stepId: step.id, missingPrerequisite: info.missing, consecutiveNoProgress: goal.consecutiveNoProgress, triggeredAt: info.now, notifiedOnce: true, blockedDeliveryKey: delivery.key };
  return clone(delivery);
}
export interface SettleGoalWaveStepInput { goalId: string; waveId: string; stepId: string; reservationId: string; executed: Omit<ExecutedGoalWaveStep, "reserved">; authExpired?: boolean; isEvidenceReadable?: (idOrRef: string) => boolean; readEvidenceText?: (assetId: string) => string | undefined; stateDir?: string; now?: number }
export interface SettleGoalWaveStepResult { outcome: "accepted" | "rework_scheduled" | "wave_waiting" | "circuit_broken" | "reconcile_required" | "discarded_stale_generation"; madeProgress: boolean; waveCompleted: boolean; goalCompleted: boolean; receipt?: VerificationReceipt; circuitBreakerReason?: string; blockedDelivery?: ProactiveDeliveryRecord; goal: GoalRecord; plan: GoalWavePlan }
export async function settleGoalWaveStepInTx(tx: Tx, input: SettleGoalWaveStepInput): Promise<SettleGoalWaveStepResult> {
  const [{ doc, continuityDoc }, memDoc] = await Promise.all([loadConvergenceDocsInTx(tx), tx.doc(BuiltinMemoryDoc)]);
  const now = input.now ?? Date.now(), goal = continuityDoc.goals[input.goalId], plan = doc.plans[input.goalId];
  if (!goal || !plan) throw new KuloHttpError(404, "wave_plan_not_found", "目标或波次计划不存在。");
  const { wave, step } = locateWaveAndStep(plan, input.waveId, input.stepId), inFlight = step.inFlight;
  if (!inFlight || inFlight.reservationId !== input.reservationId) throw new KuloHttpError(409, "stale_step_reservation", "步骤预留凭据不存在或已失效。");
  const usedSource = assertAuthorizedSource(input.executed.usedSource, plan.authorizedSources);
  for (const s of input.executed.triedSources) assertAuthorizedSource(s, plan.authorizedSources);
  const settleBreaker = async (outcome: "circuit_broken" | "reconcile_required", kind: CircuitBreakerTriggerKind, missing: string, stepStatus: GoalWaveStepStatus, madeProgress: boolean, receipt?: VerificationReceipt): Promise<SettleGoalWaveStepResult> => {
    const blockedDelivery = await tripCircuitBreakerInTx(tx, goal, plan, wave, step, { kind, missing, stepStatus, now });
    plan.updatedAt = now; bumpEpoch(doc, input.stateDir, now);
    return compact({ outcome, madeProgress, waveCompleted: false, goalCompleted: false, receipt, circuitBreakerReason: plan.circuitBreakerReason, blockedDelivery, goal: clone(goal), plan: clone(plan) });
  };
  if (goal.status === "cancelled" || goal.generation !== inFlight.reservedGeneration || goal.authEpoch !== inFlight.reservedAuthEpoch) {
    delete step.inFlight; if (step.status === "in_flight") step.status = goal.status === "cancelled" ? "paused" : "pending";
    plan.updatedAt = now; bumpEpoch(doc, input.stateDir, now);
    return { outcome: "discarded_stale_generation", madeProgress: false, waveCompleted: false, goalCompleted: false, goal: clone(goal), plan: clone(plan) };
  }
  if (input.authExpired || isPlanBackupFrozen(doc, plan, memDoc.unverifiedReplica) || !(await isLiveGoalAuthValidInTx(tx, goal, usedSource))) {
    delete step.inFlight; return settleBreaker("circuit_broken", "auth_expired", `授权已失效或被撤回（source=${usedSource}）`, "blocked", false);
  }
  step.activeSource = usedSource;
  for (const s of input.executed.triedSources) if (!step.triedSources.includes(s)) step.triedSources.push(s);
  const pendingEffects = [...input.executed.pendingEffects, ...(inFlight.externalEffectKey && input.executed.effectVerified !== true ? [`unverified_external_effect:${inFlight.externalEffectKey}`] : [])];
  const explicitById = new Map(input.executed.criteria.map((c) => [c.id, c]));
  const fullCriteria: RequiredVerificationCriterionInput[] = step.requiredCriteriaIds.map((cid) => {
    const found = explicitById.get(cid);
    if (!found) return { id: cid, result: "unverifiable", evidenceRefs: [], trustLevel: "untrusted", gap: `缺少必需验收项 ${cid} 的结果与证据。` };
    const readableOk = !input.isEvidenceReadable || (found.evidenceRefs ?? []).every((r) => input.isEvidenceReadable!(r));
    return readableOk ? { ...found, trustLevel: "untrusted" } : { id: cid, result: "unverifiable", evidenceRefs: [], trustLevel: "untrusted", gap: `验收项 ${cid} 的证据不可读。` };
  });
  for (const extra of input.executed.criteria) if (!step.requiredCriteriaIds.includes(extra.id)) fullCriteria.push({ ...extra, trustLevel: "untrusted" });
  const receipt = evaluateStepVerificationReceipt({ goal, plan, waveId: wave.id, step, attemptNumber: inFlight.attemptNumber, usedSource, state: input.executed.state, summary: input.executed.checkpointSummary, deliverable: input.executed.deliverableText, assetId: input.executed.assetId, requiredCriteria: fullCriteria, pendingEffects, isEvidenceReadable: input.isEvidenceReadable, readEvidenceText: input.readEvidenceText, now });
  step.latestReceipt = receipt;
  if (pendingEffects.length > 0) { inFlight.effectVerified = false; return settleBreaker("reconcile_required", "unknown_external_effect", `未知外部写入结果待对账（${pendingEffects.join(", ")}）`, "reconcile_required", false, receipt); }
  delete step.inFlight;
  const madeProgress = measureRealGoalProgress(plan, wave, step, receipt, input.executed, input.isEvidenceReadable);
  if (receipt.verdict === "accepted") {
    Object.assign(step, { status: "accepted" as const, deliverableRevision: receipt.deliverableRevision, assetId: input.executed.assetId, checkpointSummary: input.executed.checkpointSummary, verifiedEvidenceRefs: receipt.criteria.flatMap((c) => c.evidenceRefs) });
    delete step.lastError;
    const { waveCompleted, goalCompleted } = evaluateWaveBarrier(plan, wave);
    const updatedGoal = appendGoalCheckpointInDoc(continuityDoc, { goalId: goal.id, summary: input.executed.checkpointSummary, assetId: input.executed.assetId, madeProgress: true, status: goalCompleted ? "completed" : "active", now });
    plan.updatedAt = now; bumpEpoch(doc, input.stateDir, now);
    return { outcome: "accepted", madeProgress: true, waveCompleted, goalCompleted, receipt, goal: updatedGoal, plan: clone(plan) };
  }
  goal.consecutiveNoProgress = madeProgress ? 0 : goal.consecutiveNoProgress + 1; goal.updatedAt = now;
  const missingGap = receipt.summary ?? input.executed.error ?? `步骤 ${step.id} 未通过必需验收条件`;
  step.lastError = missingGap;
  if (goal.consecutiveNoProgress >= NO_PROGRESS_CIRCUIT_BREAKER_THRESHOLD) return settleBreaker("circuit_broken", "consecutive_no_progress", missingGap, "blocked", madeProgress, receipt);
  if (step.reworkCount + step.recoveryCount >= MAX_STEP_AUTO_RETRIES) return settleBreaker("circuit_broken", "chain_retry_exhausted", `单链自动重试预算已用尽且仍缺：${missingGap}`, "blocked", madeProgress, receipt);
  if (!step.required) {
    step.status = "failed"; const { waveCompleted, goalCompleted } = evaluateWaveBarrier(plan, wave);
    if (goalCompleted) goal.status = "completed";
    plan.updatedAt = now; bumpEpoch(doc, input.stateDir, now);
    return { outcome: "wave_waiting", madeProgress, waveCompleted, goalCompleted, receipt, goal: clone(goal), plan: clone(plan) };
  }
  step.reworkCount += 1; step.status = "rework_pending"; plan.updatedAt = now; bumpEpoch(doc, input.stateDir, now);
  return { outcome: "rework_scheduled", madeProgress, waveCompleted: false, goalCompleted: false, receipt, goal: clone(goal), plan: clone(plan) };
}

export async function freezeOnBackupRestoreInTx(tx: Tx, input: { highwaterMaxEpoch?: number; stateDir?: string; now?: number } = {}): Promise<{ frozenGoalIds: string[]; frozenPlanIds: string[]; frozenCheckBackIds: string[] }> {
  const { doc, continuityDoc } = await loadConvergenceDocsInTx(tx), now = input.now ?? Date.now();
  doc.backupFrozen = true; doc.backupFreezeReason = BACKUP_RESTORE_PAUSE_REASON;
  const frozenGoalIds: string[] = [], frozenPlanIds: string[] = [];
  for (const plan of Object.values(doc.plans)) if (plan.status !== "completed" && plan.status !== "cancelled") {
    let hasUnknownEffect = false;
    for (const w of plan.waves) if (w.status !== "completed") {
      for (const s of w.waveSteps) if (s.status !== "accepted" && s.status !== "failed") {
        if (s.status === "reconcile_required" || (s.inFlight?.externalEffectKey && !s.inFlight.effectVerified)) { s.status = "reconcile_required"; hasUnknownEffect = true; }
        else { delete s.inFlight; s.status = "paused"; }
      }
      w.status = hasUnknownEffect ? "blocked" : "paused";
    }
    delete plan.reconfirmedByEntryId;
    Object.assign(plan, { status: (hasUnknownEffect ? "blocked" : "paused") as GoalWavePlanStatus, pauseReason: BACKUP_RESTORE_PAUSE_REASON, updatedAt: now });
    frozenPlanIds.push(plan.goalId);
  }
  for (const goal of Object.values(continuityDoc.goals)) if (goal.status === "active" || goal.status === "waiting") { goal.status = "paused"; goal.revision += 1; goal.updatedAt = now; frozenGoalIds.push(goal.id); }
  const frozenCheckBackIds = pauseOpenCheckBacksInDoc(continuityDoc, BACKUP_RESTORE_PAUSE_REASON, now);
  if (frozenGoalIds.length || frozenCheckBackIds.length) continuityDoc.revision += 1;
  if (input.highwaterMaxEpoch !== undefined && Number.isSafeInteger(input.highwaterMaxEpoch)) doc.committedEpoch = Math.max(doc.committedEpoch, input.highwaterMaxEpoch);
  bumpEpoch(doc, input.stateDir, now); return { frozenGoalIds, frozenPlanIds, frozenCheckBackIds };
}
export type ExternalEffectVerificationOutcome = { status: "applied"; summary?: string; assetId?: string } | { status: "not_applied" } | { status: "unknown"; reason?: string };
export interface ReconcileGoalConvergenceOptions { stateDir: string; unverifiedReplica?: boolean; now?: number; verifyExternalEffect?: (probe: { goalId: string; waveId: string; stepId: string; externalEffectKey: string; reservedGeneration: number; reservedAuthEpoch: string }) => Promise<ExternalEffectVerificationOutcome> }
export interface ReconcileGoalConvergenceResult { mode: "normal_restart" | "backup_restore_frozen"; frozenGoalIds: string[]; frozenCheckBackIds: string[]; reconciledEffects: Array<{ goalId: string; waveId: string; stepId: string; externalEffectKey: string; outcome: "applied" | "not_applied" | "unknown_blocked" }> }
export async function reconcileGoalConvergenceOnStartup(harness: Harness, options: ReconcileGoalConvergenceOptions, ctx: Context = BG): Promise<ReconcileGoalConvergenceResult> {
  const now = options.now ?? Date.now(), highwater = readContinuityHighwater(options.stateDir);
  type Probe = { goalId: string; waveId: string; stepId: string; externalEffectKey: string; reservedGeneration: number; reservedAuthEpoch: string };
  const stage1 = await harness.commit(async (tx) => {
    const [doc, memDoc] = await Promise.all([tx.doc(GoalConvergenceDoc), tx.doc(BuiltinMemoryDoc)]);
    ensureGoalConvergenceState(doc); if (options.unverifiedReplica) doc.unverifiedReplica = true;
    if (highwater.corrupted || doc.committedEpoch < highwater.maxEpoch || Boolean(options.unverifiedReplica || doc.unverifiedReplica || memDoc.unverifiedReplica)) {
      const frozen = await freezeOnBackupRestoreInTx(tx, { highwaterMaxEpoch: highwater.corrupted ? doc.committedEpoch : highwater.maxEpoch, stateDir: options.stateDir, now });
      return { mode: "backup_restore_frozen" as const, ...frozen, probes: [] as Probe[] };
    }
    const probes: Probe[] = []; let dirty = false;
    for (const plan of Object.values(doc.plans)) if (plan.status === "active" || plan.status === "blocked") for (const w of plan.waves) for (const s of w.waveSteps) {
      const extKey = s.inFlight?.externalEffectKey ?? (s.status === "reconcile_required" ? s.externalEffectKey : undefined);
      if ((s.status === "in_flight" || s.status === "reconcile_required") && extKey && !s.inFlight?.effectVerified) {
        s.status = "reconcile_required"; dirty = true;
        probes.push({ goalId: plan.goalId, waveId: w.id, stepId: s.id, externalEffectKey: extKey, reservedGeneration: s.inFlight?.reservedGeneration ?? 1, reservedAuthEpoch: s.inFlight?.reservedAuthEpoch ?? "" });
      } else if (s.status === "in_flight" && !extKey) { delete s.inFlight; s.status = s.reworkCount > 0 ? "rework_pending" : "pending"; dirty = true; }
    }
    if (dirty) bumpEpoch(doc, options.stateDir, now); else advanceContinuityHighwater(options.stateDir, doc.committedEpoch, computeGoalConvergenceDigest(doc), now);
    return { mode: "normal_restart" as const, frozenGoalIds: [] as string[], frozenCheckBackIds: [] as string[], probes };
  }, ctx);
  if (stage1.mode === "backup_restore_frozen" || !stage1.probes.length) return { mode: stage1.mode, frozenGoalIds: stage1.frozenGoalIds, frozenCheckBackIds: stage1.frozenCheckBackIds, reconciledEffects: [] };
  const reconciledEffects: ReconcileGoalConvergenceResult["reconciledEffects"] = [];
  for (const p of stage1.probes) {
    let verified: ExternalEffectVerificationOutcome = { status: "unknown", reason: "未提供外部状态核验钩子" };
    if (options.verifyExternalEffect) { try { verified = await options.verifyExternalEffect(p); } catch (err) { verified = { status: "unknown", reason: err instanceof Error ? err.message : String(err) }; } }
    const outcome = await harness.commit(async (tx) => {
      const { doc, continuityDoc } = await loadConvergenceDocsInTx(tx), goal = continuityDoc.goals[p.goalId], plan = doc.plans[p.goalId];
      if (!goal || !plan) return "unknown_blocked" as const;
      const { wave, step } = locateWaveAndStep(plan, p.waveId, p.stepId);
      if (verified.status === "not_applied") {
        delete step.inFlight; step.status = step.reworkCount > 0 ? "rework_pending" : "pending";
        if (plan.status === "blocked" && !plan.circuitBreaker) plan.status = "active";
        if (wave.status === "blocked" && !plan.circuitBreaker) wave.status = "running";
        bumpEpoch(doc, options.stateDir, now); return "not_applied" as const;
      }
      if (verified.status === "applied") {
        const sum = redactContinuitySummary(verified.summary ?? `崩溃对账确认外部写入 ${p.externalEffectKey} 已生效`, 300), tid = `${goal.id}:${wave.id}:${step.id}`, ep = Math.max(1, step.attemptCount);
        const rep: P.WorkerReportRecord = compact({ state: "ready" as const, summary: sum, attachments: verified.assetId ? [mkStepAttachment(verified.assetId, step.id)] : undefined, at: now });
        const dRev = computeDeliverableRevision({ id: tid, runEpoch: ep, latestReport: rep }, rep);
        const reqCriteria = step.requiredCriteriaIds.map((cid) => ({ id: cid, result: "passed" as const, trustLevel: "untrusted" as const, evidenceRefs: [formatBoundEvidenceRef("criterion", tid, ep, plan.planRevision, dRev, p.externalEffectKey)] }));
        step.latestReceipt = evaluateStepVerificationReceipt({ goal, plan, waveId: wave.id, step, attemptNumber: ep, usedSource: step.activeSource, state: "ready", summary: sum, assetId: verified.assetId, requiredCriteria: reqCriteria, pendingEffects: [], now });
        delete step.inFlight;
        Object.assign(step, { status: "accepted" as const, checkpointSummary: sum, assetId: verified.assetId, deliverableRevision: step.latestReceipt.deliverableRevision, verifiedEvidenceRefs: step.latestReceipt.criteria.flatMap((c) => c.evidenceRefs) });
        const { waveCompleted, goalCompleted } = evaluateWaveBarrier(plan, wave);
        if (!waveCompleted && wave.status === "blocked" && !plan.circuitBreaker) wave.status = "running";
        if (!goalCompleted && plan.status === "blocked" && !plan.circuitBreaker) plan.status = "active";
        appendGoalCheckpointInDoc(continuityDoc, { goalId: goal.id, summary: sum, assetId: verified.assetId, madeProgress: true, status: goalCompleted ? "completed" : "active", now });
        bumpEpoch(doc, options.stateDir, now); return "applied" as const;
      }
      await tripCircuitBreakerInTx(tx, goal, plan, wave, step, { kind: "unknown_external_effect", missing: `外部动作 ${p.externalEffectKey} 状态不明（${verified.reason ?? "无法核实外部是否已生效"}），已禁止盲目重放`, stepStatus: "reconcile_required", now });
      bumpEpoch(doc, options.stateDir, now); return "unknown_blocked" as const;
    }, ctx);
    reconciledEffects.push({ goalId: p.goalId, waveId: p.waveId, stepId: p.stepId, externalEffectKey: p.externalEffectKey, outcome });
  }
  return { mode: "normal_restart", frozenGoalIds: [], frozenCheckBackIds: [], reconciledEffects };
}
export async function reconfirmRestoredGoalInTx(tx: Tx, input: { goalId: string; confirmedByEntryId: number; resumeCheckBackDueAt?: number; stateDir?: string; now?: number }): Promise<{ goal: GoalRecord; plan?: GoalWavePlan }> {
  const verifiedEntry = await verifyForegroundUserEntryInTx(tx, undefined, input.confirmedByEntryId, "重确认恢复旧备份后的历史目标");
  const [{ doc, continuityDoc }, stateDoc, asstDoc, handoffDoc] = await Promise.all([loadConvergenceDocsInTx(tx), tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(WorkHandoffDoc)]);
  ensureWorkHandoffState(handoffDoc);
  const goal = continuityDoc.goals[input.goalId]; if (!goal) throw new KuloHttpError(404, "goal_not_found", "目标记录不存在。");
  if (verifiedEntry.conversationId !== goal.conversationId) throw scheduleAuthorityDenied("禁止跨会话确认恢复旧备份后的历史目标。");
  const now = input.now ?? Date.now(), plan = doc.plans[goal.id];
  if (plan?.waves.some((w) => w.waveSteps.some((s) => s.status === "reconcile_required"))) throw new KuloHttpError(409, "reconcile_required", "该目标仍存在未完成对账的外部写入步骤，请先完成外部对账。");
  goal.generation += 1;
  const grant = handoffDoc.grants[`goal:${goal.id}`] ?? handoffDoc.grants[goal.id];
  goal.authEpoch = computeWorkTargetAuthEpoch(stateDoc, asstDoc, { targetKey: grant?.targetKey ?? `goal:${goal.id}`, topicId: grant?.topicId ?? goal.topicId, projectId: grant?.projectId !== undefined ? grant.projectId : goal.projectId, ownerId: goal.owner, generation: goal.generation });
  if (grant) Object.assign(grant, { generation: goal.generation, authEpoch: goal.authEpoch, updatedAt: now });
  Object.assign(goal, { status: "active" as const, consecutiveNoProgress: 0, revision: goal.revision + 1, updatedAt: now });
  if (plan) {
    for (const w of plan.waves) if (w.status !== "completed") { for (const s of w.waveSteps) if (s.status === "paused" || s.status === "blocked") s.status = "pending"; w.status = "pending"; }
    Object.assign(plan, { status: "active" as const, reconfirmedByEntryId: input.confirmedByEntryId, updatedAt: now });
    delete plan.pauseReason; delete plan.circuitBreaker; delete plan.circuitBreakerReason;
  }
  for (const cb of Object.values(continuityDoc.checkBacks)) if (cb.goalId === goal.id && cb.status === "paused" && cb.pauseReason === BACKUP_RESTORE_PAUSE_REASON) {
    Object.assign(cb, { status: "pending" as const, dueAt: input.resumeCheckBackDueAt ?? Math.max(cb.dueAt, now + 1_000), goalGeneration: goal.generation, goalAuthEpoch: goal.authEpoch, updatedAt: now });
    delete cb.pauseReason; advanceCheckBackGenerationInDoc(continuityDoc, cb); cb.revision += 1;
  }
  delete doc.unverifiedReplica;
  const anyStillFrozen = Object.values(doc.plans).some((p) => p.pauseReason === BACKUP_RESTORE_PAUSE_REASON) || Object.values(continuityDoc.checkBacks).some((cb) => cb.pauseReason === BACKUP_RESTORE_PAUSE_REASON) || Object.values(continuityDoc.goals).some((g) => g.id !== goal.id && g.status === "paused" && doc.backupFrozen && !doc.plans[g.id]?.reconfirmedByEntryId);
  if (!anyStillFrozen) { delete doc.backupFrozen; delete doc.backupFreezeReason; }
  continuityDoc.revision += 1; bumpEpoch(doc, input.stateDir, now);
  return compact({ goal: clone(goal), plan: plan ? clone(plan) : undefined });
}

export function buildUnifiedMarkdownDiff(previous: string, next: string, fileLabel = "relationship.md"): string {
  const oldLines = previous.replace(/\r\n?/g, "\n").split("\n"), newLines = next.replace(/\r\n?/g, "\n").split("\n");
  const out = [`--- a/${fileLabel}`, `+++ b/${fileLabel}`, `@@ -1,${oldLines.length} +1,${newLines.length} @@`], oldSet = new Set(oldLines), newSet = new Set(newLines);
  for (const l of oldLines) if (!newSet.has(l)) out.push(`-${l}`);
  for (const l of newLines) out.push(oldSet.has(l) ? ` ${l}` : `+${l}`);
  return out.join("\n");
}
export interface ProposeRelationshipEvolutionInput { conversationId: number; topicId?: string; currentContent: string; expectedSha256: string | null; directoryRevision: number; facts: readonly RelationshipFactInput[]; proposedContent?: string; summary: string; stateDir?: string; now?: number }
export async function proposeRelationshipEvolutionInTx(tx: Tx, input: ProposeRelationshipEvolutionInput): Promise<RelationshipEvolutionProposal> {
  const [doc, personalDoc] = await Promise.all([tx.doc(GoalConvergenceDoc), tx.doc(PersonalityDoc)]);
  ensureGoalConvergenceState(doc);
  const forgotten = forgottenForScope(personalDoc, null, "relationship");
  const validFacts = input.facts.filter((f) => f.epistemic === "confirmed" && !f.privateHealth && (!f.sourceKind || f.sourceKind === "user_entry" || f.sourceKind === "hub_grant") && Boolean(f.text.trim() && isSafeMemoryText(f.text.trim()) && !PSYCH_EVAL_RE.test(f.text) && !findMatchingForgottenTerm(f.text, forgotten)));
  if (!validFacts.length) throw new KuloHttpError(400, "no_confirmed_relationship_facts", "仅允许基于长期已确认（confirmed）且非隐私/未遗忘的事实生成演进提案。");
  const baseClean = isUneditedIdentityPlaceholder("relationship.md", input.currentContent) ? "" : input.currentContent.trimEnd();
  const synthesized = input.proposedContent !== undefined ? input.proposedContent : [baseClean, ...validFacts.map((f) => `- ${f.text.trim()}`).filter((l) => !baseClean.includes(l))].filter(Boolean).join("\n") + "\n";
  if (!isSafeMemoryText(synthesized) || PSYCH_EVAL_RE.test(synthesized)) throw new KuloHttpError(400, "unsafe_relationship_proposal", "协作关系提案包含敏感信息或禁止的人格心理评价。");
  const stripped = forgotten.length ? stripAllForgottenTermsFromMarkdown(synthesized, forgotten).content : synthesized;
  const antiWipe = checkRelationshipAntiWipe(baseClean, stripped);
  if (antiWipe.blocked) throw new KuloHttpError(409, "relationship_anti_wipe_blocked", antiWipe.reason ?? "拒绝大幅删减原协作关系文档。");
  if (stripped === input.currentContent) throw new KuloHttpError(400, "relationship_unchanged", "演进提案与当前文档无实质差异。");
  const summary = reqContinuityText(input.summary, "summary", 500), now = input.now ?? Date.now(), id = continuityUid("relprop");
  const payloadHash = sha256Hex(canonicalFingerprint({ expectedSha256: input.expectedSha256, directoryRevision: input.directoryRevision, proposedContent: stripped, summary }));
  const proposal: RelationshipEvolutionProposal = { id, conversationId: input.conversationId, topicId: input.topicId?.trim() || "root", status: "pending_confirmation", expectedSha256: input.expectedSha256, directoryRevision: input.directoryRevision, baseContent: input.currentContent, proposedContent: stripped, unifiedDiff: buildUnifiedMarkdownDiff(input.currentContent, stripped), summary, confirmedFactRefs: validFacts.map((f, idx) => f.id?.trim() || `fact-${idx + 1}`), payloadHash, createdAt: now, updatedAt: now };
  doc.relationshipProposals[id] = proposal; bumpEpoch(doc, input.stateDir, now); return clone(proposal);
}
export async function applyConfirmedRelationshipEvolution(harness: Harness, identityFiles: KuloIdentityFiles, input: { proposalId: string; conversationId: number; confirmedByEntryId: number; expectedPayloadHash?: string; stateDir?: string; now?: number }, ctx: Context = BG): Promise<{ proposal: RelationshipEvolutionProposal; saved: IdentitySaved }> {
  const now = input.now ?? Date.now();
  const locked = await harness.commit(async (tx) => {
    await verifyForegroundUserEntryInTx(tx, input.conversationId, input.confirmedByEntryId, "确认应用 relationship.md 演进提案");
    const [doc, personalDoc] = await Promise.all([tx.doc(GoalConvergenceDoc), tx.doc(PersonalityDoc)]);
    ensureGoalConvergenceState(doc);
    const prop = doc.relationshipProposals[input.proposalId];
    if (!prop) throw new KuloHttpError(404, "relationship_proposal_not_found", "演进提案不存在。");
    if (prop.status !== "pending_confirmation") throw new KuloHttpError(409, "relationship_proposal_settled", "该演进提案已处理，不可重复应用。");
    if (prop.conversationId !== input.conversationId) throw scheduleAuthorityDenied("禁止跨会话确认协作关系演进提案。");
    const recomputedHash = sha256Hex(canonicalFingerprint({ expectedSha256: prop.expectedSha256, directoryRevision: prop.directoryRevision, proposedContent: prop.proposedContent, summary: prop.summary }));
    if (recomputedHash !== prop.payloadHash || (input.expectedPayloadHash !== undefined && input.expectedPayloadHash !== prop.payloadHash)) throw new KuloHttpError(409, "relationship_proposal_tampered", "提案内容或版本摘要已被篡改，拒绝写入 relationship.md。");
    if (findMatchingForgottenTerm(prop.proposedContent, forgottenForScope(personalDoc, null, "relationship"))) throw new KuloHttpError(409, "forgotten_term_conflict", "提案包含用户已撤销遗忘的词条，拒绝写入 relationship.md。");
    return clone(prop);
  }, ctx);
  const expected: IdentityVersion = { directoryRevision: locked.directoryRevision, sha256: locked.expectedSha256 };
  const saved = await identityFiles.saveRelationship({ expected, content: locked.proposedContent, summary: locked.summary });
  const settled = await harness.commit(async (tx) => {
    const [doc, personalDoc] = await Promise.all([tx.doc(GoalConvergenceDoc), tx.doc(PersonalityDoc)]);
    ensureGoalConvergenceState(doc);
    const live = doc.relationshipProposals[locked.id]!;
    Object.assign(live, { status: "applied" as const, confirmedByEntryId: input.confirmedByEntryId, appliedAt: now, updatedAt: now });
    if (!saved.unchanged) personalDoc.relationshipStatus.lastUpdatedAt = now;
    bumpEpoch(doc, input.stateDir, now); return clone(live);
  }, ctx);
  return { proposal: settled, saved };
}
export async function auditConvergenceInvariantsInTx(tx: Tx): Promise<string[]> {
  const { doc, continuityDoc } = await loadConvergenceDocsInTx(tx), violations: string[] = [];
  for (const plan of Object.values(doc.plans)) {
    const goal = continuityDoc.goals[plan.goalId], planFrozen = plan.pauseReason === BACKUP_RESTORE_PAUSE_REASON;
    if (plan.status === "completed" && plan.waves.some((w) => w.status !== "completed")) violations.push(`plan:${plan.goalId}:incomplete_waves`);
    if (goal?.status === "completed" && plan.status !== "completed") violations.push(`goal:${plan.goalId}:premature_completion`);
    for (const w of plan.waves) {
      if (w.status === "completed" && w.waveSteps.some((s) => s.required && (s.status !== "accepted" || s.latestReceipt?.verdict !== "accepted"))) violations.push(`wave:${plan.goalId}:${w.id}:barrier_violated`);
      if ((w.status === "running" || w.status === "completed") && w.dependsOn.some((d) => plan.waves.find((x) => x.id === d)?.status !== "completed")) violations.push(`wave:${plan.goalId}:${w.id}:dependency_violated`);
      for (const s of w.waveSteps) {
        if (!plan.authorizedSources.includes(s.activeSource) || s.triedSources.some((src) => !plan.authorizedSources.includes(src))) violations.push(`step:${plan.goalId}:${s.id}:unauthorized_source`);
        if (s.reworkCount + s.recoveryCount > MAX_STEP_AUTO_RETRIES) violations.push(`step:${plan.goalId}:${s.id}:retry_budget_exceeded`);
        if (planFrozen && (s.status === "pending" || s.status === "rework_pending" || s.status === "in_flight")) violations.push(`step:${plan.goalId}:${s.id}:unfrozen_after_backup_restore`);
      }
    }
  }
  for (const p of Object.values(doc.relationshipProposals)) if (p.status === "applied" && (!p.confirmedByEntryId || p.confirmedByEntryId <= 0)) violations.push(`relProposal:${p.id}:unconfirmed_apply`);
  return violations;
}
