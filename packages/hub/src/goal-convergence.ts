import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import type { Harness, Tx } from "@earendil-works/pi-durable";
import type * as P from "@kulo/protocol";
import type { VerificationReceipt } from "@kulo/protocol";
import type { AssistantLedger } from "./assistant-ledger.js";
import { AssistantDoc } from "./assistant-state.js";
import { KuloHttpError } from "./core/errors.js";
import { compact } from "./core/validation.js";
import {
  assertAuthorizedSource, assertWavePrerequisitesCompleted, BACKUP_RESTORE_PAUSE_REASON, buildHubWaveEvidenceVerifier,
  bumpEpochInMemory, clearPendingDispatchInHighwater, computePersistedRecoveryCount, ensureGoalConvergenceState, evaluateStepAcceptance, evaluateWaveBarrier,
  GoalConvergenceDoc, goalStepWorkspace, goalWorkspaceVersion, hasPendingGoalExternalEffectInDoc, hasReconcileRequiredGoalExternalEffectInDoc, inspectLiveGoalAndSourceAuthInTx,
  isLedgerOwnedByStep, isLiveGoalAuthValidInTx, isPlanBackupFrozen, isTicketBoundToAnotherStepInPlan, isTicketCompatibleWithStepSource,
  locateWaveAndStep, markAttemptHistoryOutcome, MAX_STEP_AUTO_RETRIES, measureRealGoalProgress, mkStepAttachment,
  NO_PROGRESS_CIRCUIT_BREAKER_THRESHOLD, parseContinuityTicketRef, recordPendingDispatchInHighwater, runWithLedgerVerificationBarrier,
  syncContinuityHighwaterAfterCommit, validateFrozenEffectExpectation, verifyExternalEffectInHub,
  type CircuitBreakerTriggerKind, type ExecutedGoalWaveStep, type ExternalEffectVerificationOutcome,
  type FreezableGoalRecord, type GoalWave, type GoalWavePlan, type GoalWaveStep, type GoalWaveStepStatus,
  type InFlightWaveStep, type ReservedGoalWaveStep, type StepRunnerOutput,
} from "./goal-convergence-helpers.js";
import { loadConvergenceDocsInTx, tripCircuitBreakerInTx } from "./goal-convergence-reconcile.js";
import { findMatchingForgottenTerm, PersonalityDoc } from "./personality.js";
import { forgottenForScope } from "./personality-doc.js";
import type { ProactiveDeliveryRecord } from "./proactive-delivery.js";
import { resolveScheduleCallerFromState, scheduleAuthorityDenied } from "./schedule-authority.js";
import { isActiveSettingsConversation, SettingsAssistantDoc } from "./settings-doc.js";
import { KuloStateDoc } from "./state.js";
import { BuiltinMemoryDoc } from "./summary-source-doc.js";
import type { KuloUploadStore } from "./uploads.js";
import { appendGoalCheckpointInDoc, assertGoalAuthorityCurrent, bumpContinuityMutationEpochInDoc, canAgentFollowOrControlTicketInDocs, cleanContinuityRefs, cloneContinuity as clone, continuityUid, ensureWorkContinuityState, MAX_CHECKPOINT_SUMMARY_CHARS, redactContinuitySummary, reqContinuityText, validateGoalCheckpoint, WorkContinuityDoc, type GoalRecord } from "./work-continuity-doc.js";
import { WorkHandoffDoc } from "./work-handoff.js";
import { assertAuthorizationCapableSource, computeDeliverableRevision, detectUntrustedDelegationInjection, evaluateWorkVerification, formatBoundEvidenceRef, isReservedBuiltinCriterionId, sanitizeUntrustedDeliverableText, verifyCustomCriterionEvidence, type RequiredVerificationCriterionInput, type VerificationContentSourceKind } from "./work-verification.js";

export * from "./goal-convergence-effects.js";
export * from "./goal-convergence-helpers.js";
export * from "./goal-convergence-reconcile.js";

/** Commit with the project epoch so no observer can see old acceptance on a new tree. */
export async function invalidateWorkspaceGoals(tx: Tx, projectId: string, workspaceEpoch: number) {
  const [{ doc, continuityDoc }, state] = await Promise.all([loadConvergenceDocsInTx(tx), tx.doc(KuloStateDoc)]);
  const now = Date.now();
  for (const plan of Object.values(doc.plans)) {
    const goal = continuityDoc.goals[plan.goalId];
    if (!goal || goal.status === "cancelled" || plan.status === "cancelled") continue;
    const reopened = new Set<string>(), frozen = isPlanBackupFrozen(doc, plan, undefined, goal);
    for (const wave of plan.waves) {
      for (const step of wave.waveSteps) {
        if (step.status !== "accepted" || (step.workspaceEpoch ?? 0) >= workspaceEpoch) continue;
        if ((step.workspaceProjectId ?? goalStepWorkspace(state, goal, step).projectId) !== projectId) continue;
        if (step.latestReceipt) {
          step.invalidatedReceipts ??= [];
          step.invalidatedReceipts.push(clone(compact({
            projectId, workspaceEpoch: step.workspaceEpoch ?? 0, receipt: step.latestReceipt, evidenceIds: step.evidenceIds, assetIds: step.assetIds,
          })));
        }
        delete step.latestReceipt;
        // The production runner otherwise re-reads the same static assets as proof for the new tree.
        delete step.evidenceIds;
        delete step.assetIds;
        delete step.deliverableRevision;
        delete step.assetId;
        delete step.checkpointSummary;
        step.verifiedEvidenceRefs = [];
        step.status = frozen || step.externalEffectKey ? "paused" : "rework_pending";
        step.lastError = "工作区已回退，需重新核验代码。";
        const prefix = `${wave.id}:${step.id}:`;
        plan.progressSnapshot.passedRequiredCriteria = plan.progressSnapshot.passedRequiredCriteria.filter((key) => !key.startsWith(prefix));
        reopened.add(wave.id);
      }
      if (wave.dependsOn.some((id) => reopened.has(id))) reopened.add(wave.id);
      if (reopened.has(wave.id) && (wave.status === "completed" || wave.status === "running")) wave.status = "pending";
    }
    if (!reopened.size) continue;
    plan.currentWaveIndex = plan.waves.findIndex((wave) => wave.status !== "completed");
    if (plan.status === "completed") plan.status = frozen ? "paused" : "active";
    if (goal.status === "completed") goal.status = frozen ? "paused" : "active";
    plan.updatedAt = goal.updatedAt = now;
    goal.revision++; continuityDoc.revision++; bumpContinuityMutationEpochInDoc(continuityDoc); bumpEpochInMemory(doc);
  }
}

class PreRunnerDispatchAbortError extends Error {
  readonly isPreRunnerAbort = true;
  constructor(readonly causeErr: unknown) {
    super(causeErr instanceof Error ? causeErr.message : String(causeErr));
  }
}

export interface CreateGoalWavePlanInput {
  goalId: string; authorizedSources: readonly string[]; sourceKind?: VerificationContentSourceKind;
  isSourceLive?: (source: string) => boolean | Promise<boolean>; stateDir?: string; now?: number;
  waves: ReadonlyArray<{ id?: string; title?: string; dependsOn?: readonly string[]; waveSteps: ReadonlyArray<{ id?: string; title: string; required?: boolean; primarySource: string; authorizedFallbackSources?: readonly string[]; ticketId?: string; ticketRunEpoch?: number; evidenceIds?: readonly string[]; evidenceRefs?: readonly string[]; assetIds?: readonly string[]; acceptanceText?: string; requiredCriteriaIds?: readonly string[]; externalEffectKey?: string; expectedEffectKind?: string; expectedCanonicalTarget?: string; expectedOperationDigest?: string }> }>;
}

export async function createGoalWavePlanInTx(tx: Tx, input: CreateGoalWavePlanInput): Promise<GoalWavePlan> {
  assertAuthorizationCapableSource(input.sourceKind ?? "user_entry", "创建多波次目标收敛计划");
  const [{ doc, continuityDoc }, stateDoc, memDoc] = await Promise.all([loadConvergenceDocsInTx(tx), tx.doc(KuloStateDoc), tx.doc(BuiltinMemoryDoc)]);
  const goal = continuityDoc.goals[input.goalId], now = input.now ?? Date.now();
  if (!goal) throw new KuloHttpError(404, "goal_not_found", "目标记录不存在。");
  if (goal.status === "cancelled" || goal.status === "completed") throw new KuloHttpError(409, "goal_inactive", "已结束或已取消的 Goal 不可挂载波次计划。");
  const prevPlan = doc.plans[goal.id];
  if ((goal as FreezableGoalRecord).backupFrozen || (prevPlan && isPlanBackupFrozen(doc, prevPlan, memDoc.unverifiedReplica, goal))) {
    throw new KuloHttpError(409, "backup_restore_frozen", BACKUP_RESTORE_PAUSE_REASON);
  }
  if (hasPendingGoalExternalEffectInDoc(doc, goal.id)) throw new KuloHttpError(409, "external_effect_reconcile_required", "该目标存在在途或状态未明的外部写入，完成外部对账前严禁重建或覆盖波次计划。");
  const authorizedSources = cleanContinuityRefs(input.authorizedSources);
  if (!authorizedSources.length || !input.waves.length) throw new KuloHttpError(400, "invalid_wave_plan", "波次计划必须声明授权信息源与至少 1 个波次。");
  for (const src of authorizedSources) {
    if (!(await isLiveGoalAuthValidInTx(tx, goal, { activeSource: src, isSourceLive: input.isSourceLive }))) throw scheduleAuthorityDenied(`目标授权或关联信息源 '${src}' 当前无效或未在线。`);
  }
  const pinnedTicketRunEpochs: Record<string, number> = {}, boundStepTickets = new Set<string>();
  const normGoalTid = parseContinuityTicketRef(goal.ticketId)?.ticketId;
  if (normGoalTid && stateDoc.tickets?.[normGoalTid]) pinnedTicketRunEpochs[normGoalTid] = goal.ticketRunEpoch ?? stateDoc.tickets[normGoalTid]!.runEpoch;
  const waveIds = new Set<string>(), waves: GoalWave[] = [];
  for (let idx = 0; idx < input.waves.length; idx++) {
    const w = input.waves[idx]!, id = w.id?.trim() || `wave-${idx + 1}`;
    if (waveIds.has(id) || !w.waveSteps.length) throw new KuloHttpError(400, "invalid_wave_plan", `波次定义无效或重复: ${id}`);
    waveIds.add(id);
    const dependsOn = w.dependsOn !== undefined ? cleanContinuityRefs(w.dependsOn) : (idx > 0 ? [input.waves[idx - 1]?.id?.trim() || `wave-${idx}`] : []);
    if (dependsOn.some((dep) => !waveIds.has(dep) || dep === id)) throw new KuloHttpError(400, "invalid_wave_plan", `波次 ${id} 存在非法或成环依赖。`);
    const stepIds = new Set<string>(), waveSteps: GoalWaveStep[] = [];
    for (let sIdx = 0; sIdx < w.waveSteps.length; sIdx++) {
      const s = w.waveSteps[sIdx]!, sid = s.id?.trim() || `${id}-step-${sIdx + 1}`;
      if (stepIds.has(sid)) throw new KuloHttpError(400, "invalid_wave_plan", `重复的步骤 ID: ${sid}`);
      stepIds.add(sid);
      const primarySource = assertAuthorizedSource(s.primarySource, authorizedSources, "主信息源");
      const fallbacks = cleanContinuityRefs(s.authorizedFallbackSources).filter((f) => f !== primarySource).map((f) => assertAuthorizedSource(f, authorizedSources, "备用信息源"));
      const extKey = s.externalEffectKey?.trim() || undefined;
      const expKind = s.expectedEffectKind?.trim() || undefined, expTarget = s.expectedCanonicalTarget?.trim() || undefined, expDigest = s.expectedOperationDigest?.trim() || undefined;
      if (extKey) {
        const led = doc.externalEffects[extKey];
        if (led?.status === "in_flight") throw new KuloHttpError(409, "external_effect_in_flight", `外部副作用键 '${extKey}' 当前处于活跃预留执行态，禁止重复挂载。`);
        if (led?.status === "reconcile_required") throw new KuloHttpError(409, "external_effect_reconcile_required", `外部副作用键 '${extKey}' 处于待对账态，禁止挂载新计划重放。`);
        if (led?.status === "applied") throw new KuloHttpError(409, "external_effect_already_applied", `外部副作用键 '${extKey}' 已生效，禁止重复挂载执行。`);
        validateFrozenEffectExpectation([primarySource, ...fallbacks], expKind, expTarget);
      }
      let normStepTid: string | undefined, stepRunEpoch = s.ticketRunEpoch;
      if (s.ticketId?.trim()) {
        const parsedTk = parseContinuityTicketRef(s.ticketId);
        if (!parsedTk) throw scheduleAuthorityDenied(`步骤 '${sid}' 关联工单引用 '${s.ticketId}' 格式非法。`);
        normStepTid = parsedTk.ticketId;
        if (boundStepTickets.has(normStepTid)) throw new KuloHttpError(409, "step_ticket_rebind_forbidden", `工单 '${normStepTid}' 已绑定至计划内其他步骤，禁止跨步骤重复绑定。`);
        boundStepTickets.add(normStepTid);
        if (parsedTk.declaredRunEpoch !== undefined && stepRunEpoch !== undefined && stepRunEpoch !== parsedTk.declaredRunEpoch) {
          throw scheduleAuthorityDenied(`步骤 '${sid}' 关联工单 '${normStepTid}' 声明代次不一致。`);
        }
        stepRunEpoch ??= parsedTk.declaredRunEpoch ?? stateDoc.tickets?.[normStepTid]?.runEpoch;
        if (stepRunEpoch !== undefined) pinnedTicketRunEpochs[normStepTid] = stepRunEpoch;
        if (!(await isLiveGoalAuthValidInTx(tx, goal, { waveId: id, step: { id: sid, ticketId: normStepTid, ticketRunEpoch: stepRunEpoch }, activeSource: primarySource, isSourceLive: input.isSourceLive }))) {
          throw scheduleAuthorityDenied(`步骤 '${sid}' 关联工单 '${normStepTid}' 未获授权、作用域不匹配或代次已失效。`);
        }
      }
      const evIds = cleanContinuityRefs([...(s.evidenceIds ?? []), ...(s.evidenceRefs ?? [])]), asIds = cleanContinuityRefs(s.assetIds);
      waveSteps.push(compact({
        id: sid, title: reqContinuityText(s.title, "step.title", 200), required: s.required !== false,
        primarySource, authorizedFallbackSources: fallbacks, activeSource: primarySource, triedSources: [primarySource],
        ticketId: normStepTid, ticketRunEpoch: stepRunEpoch, evidenceIds: evIds.length ? evIds : undefined, assetIds: asIds.length ? asIds : undefined,
        acceptanceText: s.acceptanceText?.trim() || undefined, requiredCriteriaIds: cleanContinuityRefs(s.requiredCriteriaIds),
        externalEffectKey: extKey, expectedEffectKind: expKind, expectedCanonicalTarget: expTarget, expectedOperationDigest: expDigest,
        status: "pending" as const, attemptCount: 0, reworkCount: 0, recoveryCount: 0, attemptHistory: [], verifiedEvidenceRefs: [],
      }));
    }
    waves.push({ id, index: idx, title: w.title?.trim() || `Wave ${idx + 1}`, dependsOn, status: "pending", waveSteps });
  }
  const plan: GoalWavePlan = compact({
    goalId: goal.id, planRevision: (prevPlan?.planRevision ?? 0) + 1, breakerEpoch: prevPlan?.breakerEpoch ?? 0,
    authorizedSources, pinnedTicketRunEpochs: Object.keys(pinnedTicketRunEpochs).length ? pinnedTicketRunEpochs : undefined,
    currentWaveIndex: 0, waves, status: "active" as const,
    progressSnapshot: { passedRequiredCriteria: [], verifiedEvidenceKeys: [], verifiedDeliverableFingerprints: [], activeBlockers: [] },
    createdAt: now, updatedAt: now,
  });
  doc.plans[goal.id] = plan; bumpEpochInMemory(doc); return clone(plan);
}

export async function switchGoalStepFallbackSourceInTx(
  tx: Tx,
  input: { goalId: string; waveId: string; stepId: string; fallbackSource: string; actorId?: string; sourceKind?: VerificationContentSourceKind; isSourceLive?: (source: string) => boolean | Promise<boolean>; stateDir?: string; now?: number },
): Promise<GoalWaveStep> {
  assertAuthorizationCapableSource(input.sourceKind ?? "hub_grant", "切换授权内备用信息源");
  const [{ doc, continuityDoc }, memDoc] = await Promise.all([loadConvergenceDocsInTx(tx), tx.doc(BuiltinMemoryDoc)]);
  const goal = continuityDoc.goals[input.goalId], plan = doc.plans[input.goalId];
  if (!plan || !goal) throw new KuloHttpError(404, "wave_plan_not_found", "目标波次计划不存在。");
  if (isPlanBackupFrozen(doc, plan, memDoc.unverifiedReplica, goal)) throw new KuloHttpError(409, "backup_restore_frozen", BACKUP_RESTORE_PAUSE_REASON);
  const { wave, step } = locateWaveAndStep(plan, input.waveId, input.stepId);
  if (step.status === "reconcile_required" || (step.status === "in_flight" && Boolean(step.inFlight?.externalEffectKey)) || hasReconcileRequiredGoalExternalEffectInDoc(doc, goal.id)) {
    throw new KuloHttpError(409, "reconcile_required", "存在在途或状态未明的外部写入，完成对账前严禁换源重放。");
  }
  if (plan.circuitBreaker?.triggered || plan.status === "blocked" || goal.status === "blocked") throw new KuloHttpError(409, "circuit_breaker_open", plan.circuitBreakerReason ?? "目标已触发无进展或安全熔断，停止自动重试。");
  assertGoalAuthorityCurrent(goal, { actorId: input.actorId ?? goal.owner });
  assertWavePrerequisitesCompleted(plan, wave);
  const candidate = assertAuthorizedSource(input.fallbackSource, plan.authorizedSources, "备用信息源");
  if (candidate !== step.primarySource && !step.authorizedFallbackSources.includes(candidate)) throw new KuloHttpError(403, "unauthorized_source_expansion", `步骤 '${step.id}' 未授权切换至信息源 '${candidate}'。`);
  if (!(await isLiveGoalAuthValidInTx(tx, goal, { plan, waveId: wave.id, step, activeSource: candidate, isSourceLive: input.isSourceLive }))) throw scheduleAuthorityDenied(`备用信息源 '${candidate}' 或关联目标授权当前不可用。`);
  step.activeSource = candidate; if (!step.triedSources.includes(candidate)) step.triedSources.push(candidate);
  plan.updatedAt = input.now ?? Date.now(); bumpEpochInMemory(doc); return clone(step);
}

export interface ReserveGoalWaveStepInput {
  goalId: string; waveId: string; stepId: string; actorId?: string; fallbackSource?: string;
  ticketId?: string; evidenceIds?: readonly string[]; assetIds?: readonly string[];
  expectedGeneration?: number; expectedAuthEpoch?: string; externalEffectKey?: string;
  expectedEffectKind?: string; expectedCanonicalTarget?: string; expectedOperationDigest?: string;
  isRecoveryAttempt?: boolean; isSourceLive?: (source: string) => boolean | Promise<boolean>; stateDir?: string; now?: number;
}

export async function reserveGoalWaveStepInTx(tx: Tx, input: ReserveGoalWaveStepInput): Promise<ReservedGoalWaveStep> {
  const [{ doc, continuityDoc }, stateDoc, asstDoc, memDoc] = await Promise.all([loadConvergenceDocsInTx(tx), tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(BuiltinMemoryDoc)]);
  const goal = continuityDoc.goals[input.goalId], plan = doc.plans[input.goalId], now = input.now ?? Date.now();
  if (!goal || !plan) throw new KuloHttpError(404, "wave_plan_not_found", "目标或波次计划不存在。");
  if (isPlanBackupFrozen(doc, plan, memDoc.unverifiedReplica, goal)) throw new KuloHttpError(409, "backup_restore_frozen", BACKUP_RESTORE_PAUSE_REASON);
  const { wave, step } = locateWaveAndStep(plan, input.waveId, input.stepId), stepKey = `${wave.id}:${step.id}`;
  const inExtKey = input.externalEffectKey?.trim() || undefined;
  if (step.externalEffectKey && inExtKey && inExtKey !== step.externalEffectKey) {
    throw new KuloHttpError(409, "external_effect_key_immutable", `步骤 '${step.id}' 已冻结外部副作用键 '${step.externalEffectKey}'，严禁覆盖为 '${inExtKey}'。`);
  }
  const extKey = step.externalEffectKey ?? inExtKey;
  if (extKey && doc.externalEffects[extKey]?.status === "in_flight") {
    throw new KuloHttpError(409, "external_effect_in_flight", `外部副作用 '${extKey}' 处于活跃预留执行中（reservation=${doc.externalEffects[extKey]!.reservationId}），严禁并发重复执行。`);
  }
  if (hasReconcileRequiredGoalExternalEffectInDoc(doc, goal.id) || (extKey && doc.externalEffects[extKey]?.status === "reconcile_required")) {
    throw new KuloHttpError(409, "external_effect_reconcile_required", "存在未完成外部状态对账的步骤或副作用键，禁止盲目启动或重放。");
  }
  if (extKey && doc.externalEffects[extKey]?.status === "applied") throw new KuloHttpError(409, "external_effect_already_applied", `外部副作用 '${extKey}' 已核实生效，严禁重复执行。`);
  if (plan.circuitBreaker?.triggered || plan.status === "blocked" || goal.status === "blocked") throw new KuloHttpError(409, "circuit_breaker_open", plan.circuitBreakerReason ?? "目标已触发无进展或安全熔断，停止自动重试。");
  if (goal.status !== "active" || plan.status !== "active") throw new KuloHttpError(409, "goal_not_active", `目标状态为 ${goal.status}/${plan.status}，不可预留执行。`);
  assertGoalAuthorityCurrent(goal, { expectedGeneration: input.expectedGeneration, expectedAuthEpoch: input.expectedAuthEpoch, actorId: input.actorId ?? goal.owner });
  assertWavePrerequisitesCompleted(plan, wave);
  if ((step.status !== "pending" && step.status !== "rework_pending") || step.inFlight || plan.activeReservations?.[stepKey]) {
    throw new KuloHttpError(409, "step_not_reservable", `步骤 ${step.id} 状态为 ${step.status}，不可重复预留。`);
  }
  if (input.fallbackSource?.trim()) {
    const candidate = assertAuthorizedSource(input.fallbackSource, plan.authorizedSources, "备用信息源");
    if (candidate !== step.primarySource && !step.authorizedFallbackSources.includes(candidate)) throw new KuloHttpError(403, "unauthorized_source_expansion", `步骤 '${step.id}' 未授权切换至信息源 '${candidate}'。`);
    step.activeSource = candidate; if (!step.triedSources.includes(candidate)) step.triedSources.push(candidate);
  }
  assertAuthorizedSource(step.activeSource, plan.authorizedSources);
  if (input.ticketId?.trim()) {
    const parsedTk = parseContinuityTicketRef(input.ticketId);
    if (!parsedTk) throw scheduleAuthorityDenied(`动态绑定的工单引用 '${input.ticketId}' 格式非法。`);
    const boundTid = parsedTk.ticketId;
    if (step.ticketId && step.ticketId !== boundTid) throw new KuloHttpError(409, "step_ticket_rebind_forbidden", "禁止覆盖步骤已绑定的工单 ID。");
    if (isTicketBoundToAnotherStepInPlan(plan, boundTid, step.id, wave.id)) throw scheduleAuthorityDenied(`工单 '${boundTid}' 已绑定至计划内其他步骤，严禁跨步骤动态串单复用。`);
    const liveTk = stateDoc.tickets?.[boundTid];
    if (!liveTk || !isTicketCompatibleWithStepSource(liveTk, step.activeSource, goal, plan, step.id, wave.id, asstDoc)) {
      throw scheduleAuthorityDenied(`工单 '${boundTid}' 不存在或与当前步骤授权信息源 '${step.activeSource}' 不匹配。`);
    }
    const pinnedEpoch = plan.pinnedTicketRunEpochs?.[boundTid] ?? (boundTid === parseContinuityTicketRef(goal.ticketId)?.ticketId ? goal.ticketRunEpoch : undefined);
    if (parsedTk.declaredRunEpoch !== undefined && (liveTk.runEpoch !== parsedTk.declaredRunEpoch || (step.ticketRunEpoch !== undefined && step.ticketRunEpoch !== parsedTk.declaredRunEpoch) || (pinnedEpoch !== undefined && pinnedEpoch !== parsedTk.declaredRunEpoch))) {
      throw scheduleAuthorityDenied(`工单 '${boundTid}' 声明代次（${parsedTk.declaredRunEpoch}）与实时或计划固定代次不匹配。`);
    }
    if (pinnedEpoch !== undefined && liveTk.runEpoch !== pinnedEpoch) {
      throw scheduleAuthorityDenied(`工单 '${boundTid}' 实时运行代次（${liveTk.runEpoch}）与计划固定代次（${pinnedEpoch}）不匹配。`);
    }
    step.ticketId = boundTid;
    step.ticketRunEpoch ??= pinnedEpoch ?? parsedTk.declaredRunEpoch ?? liveTk.runEpoch;
    plan.pinnedTicketRunEpochs ??= {}; plan.pinnedTicketRunEpochs[boundTid] ??= step.ticketRunEpoch!;
  }
  if (input.evidenceIds?.length) step.evidenceIds = cleanContinuityRefs([...(step.evidenceIds ?? []), ...input.evidenceIds]);
  if (input.assetIds?.length) step.assetIds = cleanContinuityRefs([...(step.assetIds ?? []), ...input.assetIds]);
  if (!(await isLiveGoalAuthValidInTx(tx, goal, { plan, waveId: wave.id, step, activeSource: step.activeSource, isSourceLive: input.isSourceLive }))) {
    throw scheduleAuthorityDenied("目标关联的会话、工单代次或连接器授权已失效。");
  }
  let expKind = step.expectedEffectKind, expTarget = step.expectedCanonicalTarget, expDigest = step.expectedOperationDigest;
  if (extKey) {
    const inKind = input.expectedEffectKind?.trim() || undefined, inTarget = input.expectedCanonicalTarget?.trim() || undefined, inDigest = input.expectedOperationDigest?.trim() || undefined;
    if ((expKind && inKind && expKind !== inKind) || (expTarget && inTarget && expTarget !== inTarget) || (expDigest && inDigest && expDigest !== inDigest)) {
      throw new KuloHttpError(409, "external_effect_expectation_mismatch", "预留请求的预期外部动作、目标或操作摘要与计划已冻结约束冲突。");
    }
    expKind ??= inKind; expTarget ??= inTarget; expDigest ??= inDigest;
    if (!expKind || !expTarget || !expDigest) {
      throw new KuloHttpError(400, "missing_external_effect_expectation", "外部副作用步骤预留必须完整冻结 expectedEffectKind、expectedCanonicalTarget 与 expectedOperationDigest。");
    }
    validateFrozenEffectExpectation([step.activeSource], expKind, expTarget);
    step.externalEffectKey = extKey;
    step.expectedEffectKind = expKind;
    step.expectedCanonicalTarget = expTarget;
    step.expectedOperationDigest = expDigest;
  }
  const persistedRecoveries = Math.max(step.recoveryCount, computePersistedRecoveryCount(step, goal.generation));
  if (step.reworkCount + persistedRecoveries > MAX_STEP_AUTO_RETRIES) throw new KuloHttpError(409, "retry_budget_exhausted", "单委派链自动返工与恢复共享预算已耗尽，禁止跨层连乘重试。");
  step.recoveryCount = persistedRecoveries;
  const attemptNumber = step.attemptCount + 1;
  const { version, stale } = await goalWorkspaceVersion(tx, goal, step);
  if (stale) throw new KuloHttpError(409, "stale_workspace_evidence", "工单对应的工作区已回退，请重新执行验证。");
  const reservation: InFlightWaveStep = compact({
    ...version,
    reservationId: continuityUid("rsv"), reservedGeneration: goal.generation, reservedAuthEpoch: goal.authEpoch,
    reservedBreakerEpoch: plan.breakerEpoch ?? 0, reservedPlanRevision: plan.planRevision,
    activeSource: step.activeSource, attemptNumber, externalEffectKey: extKey,
    expectedEffectKind: expKind, expectedCanonicalTarget: expTarget, expectedOperationDigest: expDigest,
    dispatchPhase: "not_sent" as const, reservedAt: now,
  });
  step.attemptHistory ??= [];
  step.attemptHistory.push({ attemptNumber, generation: goal.generation, reservationId: reservation.reservationId, activeSource: step.activeSource, dispatchPhase: "not_sent", reservedAt: now, outcome: "in_flight" });
  Object.assign(step, { attemptCount: attemptNumber, status: "in_flight" as const, inFlight: reservation });
  plan.activeReservations ??= {}; plan.activeReservations[stepKey] = clone(reservation);
  if (extKey) {
    const effTid = parseContinuityTicketRef(step.ticketId ?? goal.ticketId)?.ticketId;
    const effEpoch = step.ticketRunEpoch ?? (effTid === parseContinuityTicketRef(goal.ticketId)?.ticketId ? goal.ticketRunEpoch : undefined) ?? (effTid ? plan.pinnedTicketRunEpochs?.[effTid] : undefined);
    doc.externalEffects[extKey] = compact({
      externalEffectKey: extKey, goalId: goal.id, goalGeneration: goal.generation, goalAuthEpoch: goal.authEpoch,
      planRevision: plan.planRevision, waveId: wave.id, stepId: step.id, reservationId: reservation.reservationId,
      reservedGeneration: goal.generation, reservedAuthEpoch: goal.authEpoch, activeSource: step.activeSource, source: step.activeSource,
      expectedEffectKind: expKind, expectedCanonicalTarget: expTarget, expectedOperationDigest: expDigest,
      ticketId: effTid, ticketRunEpoch: effEpoch, topicId: goal.topicId, conversationId: goal.conversationId,
      dispatchPhase: "not_sent" as const, status: "in_flight" as const, createdAt: doc.externalEffects[extKey]?.createdAt ?? now, updatedAt: now,
    });
  }
  if (wave.status === "pending") wave.status = "running";
  plan.updatedAt = now; bumpEpochInMemory(doc);
  return compact({
    goalId: goal.id, waveId: wave.id, stepId: step.id, planRevision: plan.planRevision,
    authorizedSources: [...plan.authorizedSources], authorizedFallbackSources: [...step.authorizedFallbackSources],
    requiredCriteriaIds: [...step.requiredCriteriaIds], acceptanceText: step.acceptanceText,
    stepEvidenceIds: step.evidenceIds ? [...step.evidenceIds] : undefined,
    stepAssetIds: step.assetIds ? [...step.assetIds] : undefined,
    stepTicketId: step.ticketId, goalTicketId: parseContinuityTicketRef(goal.ticketId)?.ticketId,
    reservation: clone(reservation),
  });
}

export async function markWaveStepDispatchStartedInTx(
  tx: Tx, input: { goalId: string; waveId: string; stepId: string; reservationId: string; activeSource?: string; now?: number },
): Promise<void> {
  const { doc, continuityDoc } = await loadConvergenceDocsInTx(tx), now = input.now ?? Date.now();
  const plan = doc.plans[input.goalId];
  if (!plan) throw new KuloHttpError(404, "wave_plan_not_found", "目标波次计划不存在。");
  const { step } = locateWaveAndStep(plan, input.waveId, input.stepId), stepKey = `${input.waveId}:${input.stepId}`;
  const perStepRes = plan.activeReservations?.[stepKey];
  if (!step.inFlight || step.inFlight.reservationId !== input.reservationId || (perStepRes && perStepRes.reservationId !== input.reservationId)) {
    throw new KuloHttpError(409, "stale_step_reservation", "步骤预留凭据不存在或已失效。");
  }
  const goal = continuityDoc.goals[input.goalId];
  if (!goal || (await goalWorkspaceVersion(tx, goal, step)).stale) throw new KuloHttpError(409, "stale_workspace_evidence", "工作区已回退，步骤预留已失效。");
  const extKey = step.inFlight.externalEffectKey;
  if (extKey) {
    const led = doc.externalEffects[extKey];
    if (!led || led.reservationId !== input.reservationId || led.status !== "in_flight") {
      throw new KuloHttpError(409, "stale_step_reservation", `外部副作用 '${extKey}' 预留凭据不匹配或已失效。`);
    }
    led.dispatchPhase = "dispatch_started";
    if (input.activeSource) { led.activeSource = input.activeSource; led.source = input.activeSource; }
    led.updatedAt = Math.max(led.updatedAt, now);
  }
  step.inFlight.dispatchPhase = "dispatch_started";
  if (input.activeSource) step.inFlight.activeSource = input.activeSource;
  if (perStepRes) { perStepRes.dispatchPhase = "dispatch_started"; if (input.activeSource) perStepRes.activeSource = input.activeSource; }
  const hist = [...(step.attemptHistory ?? [])].reverse().find((h) => h.reservationId === input.reservationId);
  if (hist) hist.dispatchPhase = "dispatch_started";
  plan.updatedAt = Math.max(plan.updatedAt, now);
  bumpEpochInMemory(doc);
}

export interface ExecuteGoalWaveStepInput {
  reserved: ReservedGoalWaveStep;
  runStep: (ctx: { source: string; attemptNumber: number; externalEffectKey?: string }) => Promise<StepRunnerOutput>;
  verifyLiveAuthority?: (source: string) => Promise<{ goalValid: boolean; sourceValid: boolean }>;
  saveAsset?: (artifact: { goalId: string; waveId: string; stepId: string; content: string; filename: string; mimeType: string }) => Promise<{ assetId: string }>;
  onUnhandledError?: (failedExecuted: ExecutedGoalWaveStep, error: unknown) => Promise<void>;
  redact?: (text: string) => string; now?: number;
}

export async function executeGoalWaveStep(input: ExecuteGoalWaveStepInput): Promise<ExecutedGoalWaveStep> {
  const { reserved } = input, redact = input.redact ?? ((s: string) => s), now = input.now ?? Date.now();
  let curSource = assertAuthorizedSource(reserved.reservation.activeSource, reserved.authorizedSources);
  const triedSources = [curSource], fallbackQueue = [...reserved.authorizedFallbackSources];
  let effectAttempted = false, authExpired = false;
  const buildAbortedFailure = (err: unknown): ExecutedGoalWaveStep => {
    const preAbort = err instanceof PreRunnerDispatchAbortError;
    const rawErr = preAbort ? err.causeErr : err;
    const msg = redactContinuitySummary(redact(rawErr instanceof Error ? rawErr.message : String(rawErr)), 400) || "步骤执行异常中止";
    const effTried = !preAbort && effectAttempted;
    const pendingEffects = reserved.reservation.externalEffectKey && effTried ? [`unverified_external_effect:${reserved.reservation.externalEffectKey}`] : [];
    return compact({
      reserved, usedSource: curSource, triedSources: [...triedSources], state: "failed" as const,
      checkpointSummary: redactContinuitySummary(msg, MAX_CHECKPOINT_SUMMARY_CHARS - 32) || "步骤执行失败",
      effectVerified: reserved.reservation.externalEffectKey ? (effTried ? false : undefined) : undefined,
      effectAttempted: effTried, preRunnerAbort: preAbort || undefined, authExpired: authExpired || undefined,
      pendingEffects, delegationInjectionIgnored: false, criteria: [], logicalEvidenceKeys: [], error: msg,
    });
  };
  try {
    const pickNextSource = (preferred?: string): string | undefined => {
      const next = preferred && !triedSources.includes(preferred) ? preferred : fallbackQueue.find((s) => !triedSources.includes(s));
      if (!next) return undefined;
      curSource = assertAuthorizedSource(next, reserved.authorizedSources, "备用信息源");
      triedSources.push(curSource); return curSource;
    };
    let rawOut: StepRunnerOutput | undefined, execErr: string | undefined;
    for (;;) {
      if (input.verifyLiveAuthority) {
        const liveAuth = await input.verifyLiveAuthority(curSource);
        if (!liveAuth.goalValid) { authExpired = true; execErr = "执行前复验发现目标或关联工单代次授权已失效。"; break; }
        if (!liveAuth.sourceValid) {
          if (!effectAttempted && pickNextSource()) continue;
          authExpired = true; execErr = `信息源 '${curSource}' 实时授权或在线状态已失效。`; break;
        }
      }
      try {
        if (reserved.reservation.externalEffectKey) effectAttempted = true;
        const cand = await input.runStep({ source: curSource, attemptNumber: reserved.reservation.attemptNumber, externalEffectKey: reserved.reservation.externalEffectKey });
        if (cand.requestedFallbackSource) {
          const reqSrc = assertAuthorizedSource(cand.requestedFallbackSource, reserved.authorizedSources, "备用信息源");
          if (reqSrc !== curSource && !reserved.authorizedFallbackSources.includes(reqSrc)) throw new KuloHttpError(403, "unauthorized_source_expansion", `步骤 '${reserved.stepId}' 未获授权切换至 '${reqSrc}'。`);
        }
        if (cand.sourceUnavailable && !reserved.reservation.externalEffectKey && pickNextSource(cand.requestedFallbackSource)) continue;
        rawOut = cand; break;
      } catch (err) {
        if (err instanceof PreRunnerDispatchAbortError) { effectAttempted = false; throw err; }
        if (err instanceof KuloHttpError && (err.code === "unauthorized_source_expansion" || err.code === "stale_step_reservation" || err.code === "external_effect_in_flight")) throw err;
        execErr = redactContinuitySummary(redact(err instanceof Error ? err.message : String(err)), 400) || "步骤执行异常";
        if (!reserved.reservation.externalEffectKey && pickNextSource()) { execErr = undefined; continue; }
        break;
      }
    }
    const rawSummary = sanitizeUntrustedDeliverableText(redact(rawOut?.summary ?? execErr ?? "步骤执行未返回结果"));
    const rawDeliverable = rawOut?.deliverable ? sanitizeUntrustedDeliverableText(redact(rawOut.deliverable)) : undefined;
    const delegationInjectionIgnored = detectUntrustedDelegationInjection(rawOut?.summary) || detectUntrustedDelegationInjection(rawOut?.deliverable);
    const fullBody = rawDeliverable ?? (rawSummary.length > MAX_CHECKPOINT_SUMMARY_CHARS ? rawSummary : undefined);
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
    const criteria: Array<RequiredVerificationCriterionInput & { rawEvidenceIds?: string[] }> = (rawOut?.criteria ?? [])
      .filter((c) => !isReservedBuiltinCriterionId(c.id))
      .map((c) => {
        const rawEids = [...(c.evidenceIds ?? [])].map((x) => x.trim()).filter(Boolean);
        const bound = rawEids.map((eid) => {
          if (c.result === "passed") logicalEvidenceKeys.push(`${reserved.waveId}:${reserved.stepId}:${c.id}:${eid}`);
          return formatBoundEvidenceRef("criterion", stepTicketId, reserved.reservation.attemptNumber, reserved.planRevision, dRev, eid);
        });
        return compact({ id: c.id, result: c.result, evidenceRefs: [...bound, ...(c.evidenceRefs ?? [])], rawEvidenceIds: rawEids.length ? rawEids : undefined, trustLevel: "untrusted" as const, gap: c.gap });
      });
    return compact({
      reserved, usedSource: curSource, triedSources, state, checkpointSummary, deliverableText, assetId,
      effectVerified: rawOut?.effectVerified, effectAttempted: effectAttempted || undefined, authExpired: authExpired || undefined,
      pendingEffects: [...(rawOut?.pendingEffects ?? [])], delegationInjectionIgnored, criteria, logicalEvidenceKeys, error: execErr,
    });
  } catch (err) {
    if (input.onUnhandledError) await input.onUnhandledError(buildAbortedFailure(err), err);
    throw err instanceof PreRunnerDispatchAbortError ? err.causeErr : err;
  }
}
export const executeGoalWaveParallel = (inputs: readonly ExecuteGoalWaveStepInput[]): Promise<ExecutedGoalWaveStep[]> =>
  Promise.all(inputs.map((item) => executeGoalWaveStep(item)));

export interface SettleGoalWaveStepInput {
  goalId: string; waveId: string; stepId: string; reservationId: string; executed: Omit<ExecutedGoalWaveStep, "reserved">; authExpired?: boolean;
  isEvidenceReadable?: (idOrRef: string) => boolean; readEvidenceText?: (assetId: string) => string | undefined;
  evidenceTextById?: ReadonlyMap<string, string>;
  verifyLiveEvidenceInTx?: (tx: Tx) => Promise<{ isEvidenceReadable: (idOrRef: string) => boolean; readEvidenceText: (assetId: string) => string | undefined; evidenceTextById?: ReadonlyMap<string, string>; evidenceTexts?: readonly string[]; verifyBatchAlive?: (checkTainted?: boolean) => Promise<boolean> }>;
  isSourceLive?: (source: string) => boolean | Promise<boolean>; stateDir?: string; now?: number;
}
export interface SettleGoalWaveStepResult {
  outcome: "accepted" | "rework_scheduled" | "wave_waiting" | "circuit_broken" | "reconcile_required" | "discarded_stale_generation";
  madeProgress: boolean; waveCompleted: boolean; goalCompleted: boolean; receipt?: VerificationReceipt;
  circuitBreakerReason?: string; blockedDelivery?: ProactiveDeliveryRecord; goal: GoalRecord; plan: GoalWavePlan;
}

export async function settleGoalWaveStepInTx(tx: Tx, input: SettleGoalWaveStepInput): Promise<SettleGoalWaveStepResult> {
  const [{ doc, continuityDoc }, memDoc, personalDoc] = await Promise.all([loadConvergenceDocsInTx(tx), tx.doc(BuiltinMemoryDoc), tx.doc(PersonalityDoc)]);
  const now = input.now ?? Date.now(), goal = continuityDoc.goals[input.goalId], plan = doc.plans[input.goalId];
  if (!goal || !plan) throw new KuloHttpError(404, "wave_plan_not_found", "目标或波次计划不存在。");
  const { wave, step } = locateWaveAndStep(plan, input.waveId, input.stepId), stepKey = `${wave.id}:${step.id}`, inFlight = step.inFlight;
  const perStepRes = plan.activeReservations?.[stepKey];
  if (!inFlight || inFlight.reservationId !== input.reservationId || (perStepRes && perStepRes.reservationId !== input.reservationId)) {
    throw new KuloHttpError(409, "stale_step_reservation", "步骤预留凭据不存在或已失效。");
  }
  const frozenStepExtKey = step.externalEffectKey?.trim() || undefined;
  const inFlightExtKey = inFlight.externalEffectKey?.trim() || undefined;
  const perStepExtKey = perStepRes?.externalEffectKey?.trim() || undefined;
  const extKey = inFlightExtKey ?? frozenStepExtKey;
  if (extKey && doc.externalEffects[extKey] && !isLedgerOwnedByStep(doc.externalEffects[extKey], { goalId: goal.id, waveId: wave.id, stepId: step.id, reservationId: input.reservationId })) {
    throw new KuloHttpError(409, "stale_step_reservation", `外部副作用 '${extKey}' 账本预留凭据或所属目标已变更，拒绝过期预留结算。`);
  }
  const mismatchedOwnedLedger = Object.values(doc.externalEffects).find((e) =>
    e && frozenStepExtKey && e.externalEffectKey !== frozenStepExtKey
    && isLedgerOwnedByStep(e, { goalId: goal.id, waveId: wave.id, stepId: step.id, reservationId: input.reservationId }));
  const hasExtKeyMismatch = Boolean(
    (frozenStepExtKey && inFlightExtKey && frozenStepExtKey !== inFlightExtKey)
    || (frozenStepExtKey && perStepExtKey && frozenStepExtKey !== perStepExtKey)
    || (inFlightExtKey && perStepExtKey && inFlightExtKey !== perStepExtKey)
    || mismatchedOwnedLedger,
  );
  const clearActiveStepReservation = () => {
    delete step.inFlight;
    if (plan.activeReservations) {
      delete plan.activeReservations[stepKey];
      if (!Object.keys(plan.activeReservations).length) delete plan.activeReservations;
    }
  };
  const isStepSrcAllowed = (s: string) => plan.authorizedSources.includes(s) && (s === step.primarySource || step.authorizedFallbackSources.includes(s));
  const usedSource = isStepSrcAllowed(input.executed.usedSource) ? input.executed.usedSource : inFlight.activeSource;
  const illegalSource = !isStepSrcAllowed(input.executed.usedSource) || input.executed.triedSources.some((s) => !isStepSrcAllowed(s));
  const updateExtLedger = (st: "reconcile_required" | "applied" | "not_applied", reason?: string) => {
    const curLed = extKey ? doc.externalEffects[extKey] : undefined;
    if (!isLedgerOwnedByStep(curLed, { goalId: goal.id, waveId: wave.id, stepId: step.id, reservationId: input.reservationId }) || (curLed.status === "applied" && st !== "applied")) return;
    Object.assign(curLed, {
      status: st, updatedAt: now, ...(st === "applied" ? { verifiedSummary: input.executed.checkpointSummary, verifiedAssetId: input.executed.assetId } : {}),
      ...(reason ? { lastReason: reason } : {}),
    });
    if (st === "not_applied" || st === "applied") delete curLed.dispatchPhase;
  };
  const settleBreaker = async (
    outcome: "circuit_broken" | "reconcile_required", kind: CircuitBreakerTriggerKind,
    missing: string, stepStatus: GoalWaveStepStatus, madeProgress: boolean, receipt?: VerificationReceipt,
  ): Promise<SettleGoalWaveStepResult> => {
    markAttemptHistoryOutcome(step, inFlight.reservationId, outcome, now);
    clearActiveStepReservation();
    const blockedDelivery = await tripCircuitBreakerInTx(tx, goal, plan, wave, step, { kind, missing, stepStatus, now });
    plan.updatedAt = now; bumpEpochInMemory(doc);
    return compact({ outcome, madeProgress, waveCompleted: false, goalCompleted: false, receipt, circuitBreakerReason: plan.circuitBreakerReason, blockedDelivery, goal: clone(goal), plan: clone(plan) });
  };
  if (hasExtKeyMismatch) {
    for (const k of new Set([frozenStepExtKey, inFlightExtKey, perStepExtKey, mismatchedOwnedLedger?.externalEffectKey].filter((x): x is string => Boolean(x)))) {
      const l = doc.externalEffects[k];
      if (isLedgerOwnedByStep(l, { goalId: goal.id, waveId: wave.id, stepId: step.id, reservationId: input.reservationId }) && l.status !== "applied") {
        Object.assign(l, { status: "reconcile_required" as const, lastReason: "external_effect_key_mismatch", updatedAt: now });
      }
    }
    return settleBreaker("reconcile_required", "unknown_external_effect", `计划步骤冻结副作用键 '${frozenStepExtKey ?? ""}' 与在途预留或账本键 '${inFlightExtKey ?? mismatchedOwnedLedger?.externalEffectKey ?? ""}' 不一致，已隔离待对账`, "reconcile_required", false);
  }
  if (input.executed.preRunnerAbort && input.executed.effectAttempted === false) {
    if (extKey) {
      updateExtLedger("not_applied", input.executed.error);
      if (doc.externalEffects[extKey]?.reservationId === input.reservationId) doc.externalEffects[extKey]!.dispatchPhase = "not_sent";
    }
    const lastHist = [...(step.attemptHistory ?? [])].reverse().find((h) => h.reservationId === inFlight.reservationId);
    if (lastHist) lastHist.dispatchPhase = "not_sent";
    markAttemptHistoryOutcome(step, inFlight.reservationId, "not_sent_reset", now);
    clearActiveStepReservation();
    step.status = goal.status === "cancelled" ? "paused" : "rework_pending";
    step.lastError = input.executed.error ?? input.executed.checkpointSummary;
    plan.updatedAt = now; bumpEpochInMemory(doc);
    return { outcome: "rework_scheduled", madeProgress: false, waveCompleted: false, goalCompleted: false, goal: clone(goal), plan: clone(plan) };
  }
  const { version, stale } = await goalWorkspaceVersion(tx, goal, step);
  if (stale || goal.status === "cancelled" || goal.generation !== inFlight.reservedGeneration || goal.authEpoch !== inFlight.reservedAuthEpoch
      || (inFlight.reservedPlanRevision !== undefined && plan.planRevision !== inFlight.reservedPlanRevision)) {
    if (extKey) updateExtLedger(input.executed.effectVerified === true ? "applied" : (input.executed.effectAttempted === false ? "not_applied" : "reconcile_required"));
    markAttemptHistoryOutcome(step, inFlight.reservationId, "stale_generation", now);
    clearActiveStepReservation();
    if (step.status === "in_flight") step.status = goal.status === "cancelled" ? "paused" : (extKey && input.executed.effectVerified !== true && input.executed.effectAttempted !== false ? "reconcile_required" : "pending");
    plan.updatedAt = now; bumpEpochInMemory(doc);
    return { outcome: "discarded_stale_generation", madeProgress: false, waveCompleted: false, goalCompleted: false, goal: clone(goal), plan: clone(plan) };
  }
  const breakerAlreadyTripped = Boolean(plan.circuitBreaker?.triggered || plan.status === "blocked" || goal.status === "blocked" || (inFlight.reservedBreakerEpoch !== undefined && (plan.breakerEpoch ?? 0) !== inFlight.reservedBreakerEpoch));
  if (illegalSource || input.authExpired || input.executed.authExpired || isPlanBackupFrozen(doc, plan, memDoc.unverifiedReplica, goal)
      || !(await isLiveGoalAuthValidInTx(tx, goal, { plan, waveId: wave.id, step, activeSource: usedSource, isSourceLive: input.isSourceLive }))) {
    if (extKey) updateExtLedger(input.executed.effectVerified === true ? "applied" : (input.executed.effectAttempted === false ? "not_applied" : "reconcile_required"), "auth_expired");
    return settleBreaker("circuit_broken", "auth_expired", illegalSource ? "检测到超出原始授权域的信息源切换" : `授权已失效或被撤回（source=${usedSource}）`, "blocked", false);
  }
  step.activeSource = usedSource;
  for (const s of input.executed.triedSources) if (isStepSrcAllowed(s) && !step.triedSources.includes(s)) step.triedSources.push(s);
  const liveEv = input.verifyLiveEvidenceInTx ? await input.verifyLiveEvidenceInTx(tx) : undefined;
  const isEvidenceReadable = liveEv?.isEvidenceReadable ?? input.isEvidenceReadable;
  const readEvidenceText = liveEv?.readEvidenceText ?? input.readEvidenceText;
  const evidenceTextById = liveEv?.evidenceTextById ?? input.evidenceTextById;
  const extPending = Boolean(extKey && input.executed.effectVerified !== true && input.executed.effectAttempted !== false);
  const pendingEffects = [...input.executed.pendingEffects, ...(extPending ? [`unverified_external_effect:${extKey}`] : [])];
  const receipt = evaluateStepAcceptance({
    goal, plan, waveId: wave.id, step, attemptNumber: inFlight.attemptNumber, usedSource,
    state: input.executed.state, summary: input.executed.checkpointSummary, deliverable: input.executed.deliverableText,
    assetId: input.executed.assetId, explicitCriteria: input.executed.criteria, pendingEffects,
    isEvidenceReadable, readEvidenceText, evidenceTextById, evidenceTexts: liveEv?.evidenceTexts, now,
  });
  const forgotten = forgottenForScope(personalDoc, goal.projectId ?? null);
  const textsToScan = [input.executed.checkpointSummary, input.executed.deliverableText, ...(input.executed.assetId ? [readEvidenceText?.(input.executed.assetId)] : []), ...(liveEv?.evidenceTexts ?? [])];
  if (forgotten.length && textsToScan.some((t) => Boolean(t && findMatchingForgottenTerm(t, forgotten)))) {
    const gap = "步骤摘要或引用证据包含用户已遗忘/撤销的内容，拒绝签发验收。";
    const idx = receipt.criteria.findIndex((c) => c.id === "deliverable_evidence");
    const patched: P.VerificationCriterionResult = { id: "deliverable_evidence", result: "unverifiable", evidenceRefs: [], trustLevel: "untrusted", gap };
    if (idx >= 0) receipt.criteria[idx] = patched; else receipt.criteria.push(patched);
    if (receipt.verdict === "accepted") { receipt.verdict = "unverifiable"; receipt.summary = gap; }
  }
  if (receipt.verdict === "accepted" && liveEv?.verifyBatchAlive && !(await liveEv.verifyBatchAlive(true))) {
    const gap = "结算提交前最终批量核验发现引用账本事件已被删除或版本变更，拒绝签发验收。";
    const idx = receipt.criteria.findIndex((c) => c.id === "deliverable_evidence");
    const patched: P.VerificationCriterionResult = { id: "deliverable_evidence", result: "unverifiable", evidenceRefs: [], trustLevel: "untrusted", gap };
    if (idx >= 0) receipt.criteria[idx] = patched; else receipt.criteria.push(patched);
    receipt.verdict = "blocked"; receipt.summary = gap;
  }
  Object.assign(step, version, { latestReceipt: receipt });
  if (pendingEffects.length > 0) {
    inFlight.effectVerified = false; updateExtLedger("reconcile_required", pendingEffects.join(", "));
    return settleBreaker("reconcile_required", "unknown_external_effect", `未知外部写入结果待对账（${pendingEffects.join(", ")}）`, "reconcile_required", false, receipt);
  }
  if (extKey) updateExtLedger(input.executed.effectVerified === true ? "applied" : "not_applied");
  clearActiveStepReservation();
  if (breakerAlreadyTripped) {
    const accepted = receipt.verdict === "accepted";
    markAttemptHistoryOutcome(step, inFlight.reservationId, accepted ? "accepted" : "circuit_broken", now);
    if (accepted) {
      Object.assign(step, { status: "accepted" as const, deliverableRevision: receipt.deliverableRevision, assetId: input.executed.assetId, checkpointSummary: input.executed.checkpointSummary, verifiedEvidenceRefs: receipt.criteria.flatMap((c) => c.evidenceRefs) });
      delete step.lastError;
    } else { step.status = "blocked"; step.lastError = receipt.summary ?? input.executed.error ?? `步骤 ${step.id} 未通过验收`; }
    goal.status = "blocked"; plan.status = "blocked"; wave.status = "blocked"; plan.updatedAt = now; bumpEpochInMemory(doc);
    return compact({ outcome: "circuit_broken" as const, madeProgress: false, waveCompleted: false, goalCompleted: false, receipt, circuitBreakerReason: plan.circuitBreakerReason, goal: clone(goal), plan: clone(plan) });
  }
  const madeProgress = measureRealGoalProgress(plan, wave, step, receipt, input.executed, isEvidenceReadable);
  if (receipt.verdict === "accepted") {
    markAttemptHistoryOutcome(step, inFlight.reservationId, "accepted", now);
    Object.assign(step, { status: "accepted" as const, deliverableRevision: receipt.deliverableRevision, assetId: input.executed.assetId, checkpointSummary: input.executed.checkpointSummary, verifiedEvidenceRefs: receipt.criteria.flatMap((c) => c.evidenceRefs) });
    delete step.lastError;
    const { waveCompleted, goalCompleted } = evaluateWaveBarrier(plan, wave);
    const updatedGoal = appendGoalCheckpointInDoc(continuityDoc, { goalId: goal.id, summary: input.executed.checkpointSummary, assetId: input.executed.assetId, madeProgress: true, status: goalCompleted ? "completed" : "active", now });
    plan.updatedAt = now; bumpEpochInMemory(doc);
    return { outcome: "accepted", madeProgress: true, waveCompleted, goalCompleted, receipt, goal: updatedGoal, plan: clone(plan) };
  }
  goal.consecutiveNoProgress = madeProgress ? 0 : goal.consecutiveNoProgress + 1; goal.updatedAt = now;
  const missingGap = receipt.summary ?? input.executed.error ?? `步骤 ${step.id} 未通过必需验收条件`;
  step.lastError = missingGap;
  if (goal.consecutiveNoProgress >= NO_PROGRESS_CIRCUIT_BREAKER_THRESHOLD) return settleBreaker("circuit_broken", "consecutive_no_progress", missingGap, "blocked", madeProgress, receipt);
  if (step.reworkCount + step.recoveryCount >= MAX_STEP_AUTO_RETRIES) return settleBreaker("circuit_broken", "chain_retry_exhausted", `单链自动重试预算已用尽且仍缺：${missingGap}`, "blocked", madeProgress, receipt);
  if (!step.required) {
    markAttemptHistoryOutcome(step, inFlight.reservationId, "failed", now);
    step.status = "failed"; const { waveCompleted, goalCompleted } = evaluateWaveBarrier(plan, wave);
    if (goalCompleted) goal.status = "completed";
    plan.updatedAt = now; bumpEpochInMemory(doc);
    return { outcome: "wave_waiting", madeProgress, waveCompleted, goalCompleted, receipt, goal: clone(goal), plan: clone(plan) };
  }
  markAttemptHistoryOutcome(step, inFlight.reservationId, "rework", now);
  step.reworkCount += 1; step.status = "rework_pending"; plan.updatedAt = now; bumpEpochInMemory(doc);
  return { outcome: "rework_scheduled", madeProgress, waveCompleted: false, goalCompleted: false, receipt, goal: clone(goal), plan: clone(plan) };
}

export async function advanceHubGoalWaveStep(opts: {
  harness: Harness; stateDir: string; assistantLedger: AssistantLedger; uploads: KuloUploadStore;
  redact: (s: string) => string; isSourceLive?: (source: string) => boolean | Promise<boolean>;
  onScheduleChanged?: (ctx: Context) => Promise<void>;
  waveRunner?: (ctx: { goalId: string; waveId: string; stepId: string; source: string; attemptNumber: number; externalEffectKey?: string }) => Promise<StepRunnerOutput>;
  extVerifier?: (probe: { goalId: string; waveId: string; stepId: string; externalEffectKey: string; reservedGeneration: number; reservedAuthEpoch: string; reservationId?: string; expectedEffectKind?: string; expectedCanonicalTarget?: string; expectedOperationDigest?: string }) => Promise<ExternalEffectVerificationOutcome>;
  input: {
    conversationId: number; automaticTurn?: boolean; goalId: string; waveId: string; stepId: string;
    fallbackSource?: string; ticketId?: string; evidenceIds?: readonly string[]; assetIds?: readonly string[];
    externalEffectKey?: string; expectedEffectKind?: string; expectedCanonicalTarget?: string; expectedOperationDigest?: string; now: number;
  };
  ctx?: Context;
}): Promise<{ settled: SettleGoalWaveStepResult }> {
  const { harness, stateDir, assistantLedger, uploads, redact, input: inp } = opts, ctx = opts.ctx ?? BG;
  const reserved = await harness.commit(async (tx) => {
    const [st, sa] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(SettingsAssistantDoc)]);
    const caller = resolveScheduleCallerFromState(st, { conversationId: inp.conversationId, isAutomaticTurn: Boolean(inp.automaticTurn) });
    if (caller.isWorker || caller.isAutomaticTurn || isActiveSettingsConversation(inp.conversationId, sa)) throw scheduleAuthorityDenied();
    return reserveGoalWaveStepInTx(tx, {
      goalId: inp.goalId, waveId: inp.waveId, stepId: inp.stepId, actorId: caller.callerId,
      fallbackSource: inp.fallbackSource, ticketId: inp.ticketId, evidenceIds: inp.evidenceIds, assetIds: inp.assetIds,
      externalEffectKey: inp.externalEffectKey, expectedEffectKind: inp.expectedEffectKind,
      expectedCanonicalTarget: inp.expectedCanonicalTarget, expectedOperationDigest: inp.expectedOperationDigest,
      isSourceLive: opts.isSourceLive, now: inp.now,
    });
  }, ctx);
  let stepSettled = false, runnerInvoked = false, settlingPromise: Promise<void> | undefined;
  const settleFailure = async (failedExec: ExecutedGoalWaveStep) => {
    if (stepSettled) return;
    if (settlingPromise) { await settlingPromise; return; }
    const normalizedExec: ExecutedGoalWaveStep = runnerInvoked
      ? failedExec
      : { ...failedExec, effectAttempted: false, preRunnerAbort: true, effectVerified: undefined, pendingEffects: [] };
    settlingPromise = (async () => {
      const s = await harness.commit((tx) => settleGoalWaveStepInTx(tx, {
        goalId: reserved.goalId, waveId: reserved.waveId, stepId: reserved.stepId,
        reservationId: reserved.reservation.reservationId, executed: normalizedExec, isSourceLive: opts.isSourceLive, now: inp.now,
      }), BG);
      stepSettled = true;
      await syncContinuityHighwaterAfterCommit(harness, stateDir, inp.now, BG).catch(() => {});
      if (s.outcome === "circuit_broken" || s.outcome === "reconcile_required" || s.goalCompleted) await opts.onScheduleChanged?.(BG).catch(() => {});
    })().finally(() => { settlingPromise = undefined; });
    await settlingPromise;
  };
  try {
    await syncContinuityHighwaterAfterCommit(harness, stateDir, inp.now, ctx);
    const executed = await executeGoalWaveStep({
      reserved, redact, now: inp.now, onUnhandledError: async (failedExec) => { await settleFailure(failedExec); },
      verifyLiveAuthority: (src) => harness.commit(async (tx) => {
        const [{ doc: conv, continuityDoc: cont }, mem] = await Promise.all([loadConvergenceDocsInTx(tx), tx.doc(BuiltinMemoryDoc)]);
        const g = cont.goals[reserved.goalId], pl = conv.plans[reserved.goalId];
        if (!g || !pl || g.generation !== reserved.reservation.reservedGeneration || g.authEpoch !== reserved.reservation.reservedAuthEpoch
            || pl.planRevision !== reserved.planRevision || isPlanBackupFrozen(conv, pl, mem.unverifiedReplica, g)) {
          return { goalValid: false, sourceValid: false };
        }
        let stp: GoalWaveStep | undefined;
        try { ({ step: stp } = locateWaveAndStep(pl, reserved.waveId, reserved.stepId)); } catch { return { goalValid: false, sourceValid: false }; }
        if (src !== stp.primarySource && !stp.authorizedFallbackSources.includes(src)) return { goalValid: true, sourceValid: false };
        return inspectLiveGoalAndSourceAuthInTx(tx, g, { plan: pl, waveId: reserved.waveId, step: stp, activeSource: src, isSourceLive: opts.isSourceLive });
      }, ctx),
      saveAsset: async (art) => ({ assetId: uploads.saveUpload({ name: art.filename, mimeType: art.mimeType, bytes: Buffer.from(art.content, "utf8"), ownerId: `conversation:${inp.conversationId}`, idempotencyKey: `wave:${art.goalId}:${art.waveId}:${art.stepId}:${reserved.reservation.attemptNumber}` }).id }),
      runStep: async (rc) => {
        let recordedPending = false;
        try {
          recordPendingDispatchInHighwater(stateDir, {
            reservationId: reserved.reservation.reservationId,
            goalId: reserved.goalId, waveId: reserved.waveId, stepId: reserved.stepId,
            externalEffectKey: rc.externalEffectKey, at: inp.now,
          });
          recordedPending = true;
          await harness.commit((tx) => markWaveStepDispatchStartedInTx(tx, {
            goalId: reserved.goalId, waveId: reserved.waveId, stepId: reserved.stepId,
            reservationId: reserved.reservation.reservationId, activeSource: rc.source, now: inp.now,
          }), ctx);
          await syncContinuityHighwaterAfterCommit(harness, stateDir, inp.now, ctx);
        } catch (preErr) {
          if (recordedPending) {
            try { clearPendingDispatchInHighwater(stateDir, reserved.reservation.reservationId, inp.now); } catch { /* disk error preserved */ }
          }
          throw new PreRunnerDispatchAbortError(preErr);
        }
        runnerInvoked = true;
        const out: StepRunnerOutput = opts.waveRunner
          ? await opts.waveRunner({ goalId: reserved.goalId, waveId: reserved.waveId, stepId: reserved.stepId, ...rc })
          : await runProductionHubWaveStep({ harness, assistantLedger, uploads, goalId: reserved.goalId, waveId: reserved.waveId, stepId: reserved.stepId, conversationId: inp.conversationId, source: rc.source, isSourceLive: opts.isSourceLive, redact, ctx });
        if (rc.externalEffectKey) {
          const verifier = opts.extVerifier ?? ((p) => verifyExternalEffectInHub(harness, p, ctx));
          const eff = await verifier({
            goalId: reserved.goalId, waveId: reserved.waveId, stepId: reserved.stepId, externalEffectKey: rc.externalEffectKey,
            reservedGeneration: reserved.reservation.reservedGeneration, reservedAuthEpoch: reserved.reservation.reservedAuthEpoch,
            reservationId: reserved.reservation.reservationId, expectedEffectKind: reserved.reservation.expectedEffectKind,
            expectedCanonicalTarget: reserved.reservation.expectedCanonicalTarget, expectedOperationDigest: reserved.reservation.expectedOperationDigest,
          });
          return { ...out, effectVerified: eff.status === "applied", ...(eff.status === "unknown" ? { pendingEffects: [...(out.pendingEffects ?? []), `unverified_external_effect:${rc.externalEffectKey}`] } : {}) };
        }
        return { ...out, effectVerified: undefined };
      },
    });
    const candidateIds = [
      ...(executed.assetId ? [executed.assetId] : []),
      ...(reserved.stepEvidenceIds ?? []),
      ...(reserved.stepAssetIds ?? []),
      ...(reserved.stepTicketId ? [`ticket:${reserved.stepTicketId}`, reserved.stepTicketId] : []),
      ...(!reserved.stepTicketId && reserved.goalTicketId ? [`ticket:${reserved.goalTicketId}`, reserved.goalTicketId] : []),
      ...(inp.evidenceIds ?? []),
      ...(inp.assetIds ?? []),
      ...executed.criteria.flatMap((c) => c.rawEvidenceIds ?? []),
    ];
    const buildEvInTx = async (liveTx?: Tx) => {
      const liveDocs = liveTx
        ? {
            st: await liveTx.doc(KuloStateDoc), asst: await liveTx.doc(AssistantDoc),
            cont: await liveTx.doc(WorkContinuityDoc), conv: await liveTx.doc(GoalConvergenceDoc),
            handoff: await liveTx.doc(WorkHandoffDoc), personal: await liveTx.doc(PersonalityDoc),
          }
        : undefined;
      return buildHubWaveEvidenceVerifier({
        harness, assistantLedger, uploads, goalId: reserved.goalId, waveId: reserved.waveId, stepId: reserved.stepId,
        conversationId: inp.conversationId, activeSource: executed.usedSource, isSourceLive: opts.isSourceLive, candidateIds, redact, liveDocs, ctx,
      });
    };
    const evVerifier = await buildEvInTx();
    const settled = await runWithLedgerVerificationBarrier(assistantLedger, () => harness.commit((tx) => settleGoalWaveStepInTx(tx, {
      goalId: reserved.goalId, waveId: reserved.waveId, stepId: reserved.stepId, reservationId: reserved.reservation.reservationId,
      executed, isEvidenceReadable: evVerifier.isEvidenceReadable, readEvidenceText: evVerifier.readEvidenceText,
      evidenceTextById: evVerifier.evidenceTextById, verifyLiveEvidenceInTx: (liveTx) => buildEvInTx(liveTx),
      isSourceLive: opts.isSourceLive, now: inp.now,
    }), ctx));
    stepSettled = true;
    await syncContinuityHighwaterAfterCommit(harness, stateDir, inp.now, ctx);
    if (settled.outcome === "circuit_broken" || settled.outcome === "reconcile_required" || settled.goalCompleted) await opts.onScheduleChanged?.(ctx);
    return { settled };
  } catch (err) {
    if (!stepSettled) {
      await settleFailure({
        reserved, usedSource: reserved.reservation.activeSource, triedSources: [reserved.reservation.activeSource],
        state: "failed", checkpointSummary: redact(err instanceof Error ? err.message : String(err)).slice(0, 300) || "步骤执行异常",
        effectAttempted: runnerInvoked, preRunnerAbort: !runnerInvoked || undefined,
        pendingEffects: runnerInvoked && reserved.reservation.externalEffectKey ? [`unverified_external_effect:${reserved.reservation.externalEffectKey}`] : [],
        delegationInjectionIgnored: false, criteria: [], logicalEvidenceKeys: [],
        error: redact(err instanceof Error ? err.message : String(err)).slice(0, 300) || undefined,
      });
    }
    throw err;
  }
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
  const customCritIds = step.requiredCriteriaIds.filter((cid) => !isReservedBuiltinCriterionId(cid));
  const goalDescById = new Map((goal.acceptanceCriteria ?? []).map((c) => [c.id, c.description]));
  const evalCustomCrits = (evIds: string[], texts: string[]) => customCritIds.map((cid) => {
    const rel = verifyCustomCriterionEvidence(cid, goalDescById.get(cid), texts, { stepTitle: step.title, goalSummary: goal.assistantDistillation, usedSource: opts.source });
    return compact({ id: cid, result: rel.status, evidenceIds: rel.status === "passed" ? evIds : undefined, gap: rel.gap });
  });
  if (step.ticketId) {
    const parsedStepTk = parseContinuityTicketRef(step.ticketId);
    if (!parsedStepTk) return { state: "failed", summary: `关联工单引用 '${step.ticketId}' 格式非法。` };
    const boundTid = parsedStepTk.ticketId, tk = st?.tickets?.[boundTid];
    if (!tk) return { state: "blocked", summary: `关联工单 '${boundTid}' 尚未就绪或不存在，等待真实工单执行结果。` };
    if (!isTicketCompatibleWithStepSource(tk, opts.source, goal, plan, step.id, opts.waveId, asst)) return { state: "failed", summary: `关联工单 '${boundTid}' 来源、作用域或步骤归属与当前步骤信息源 '${opts.source}' 不匹配。` };
    const pinnedEpoch = plan.pinnedTicketRunEpochs?.[boundTid], goalEpoch = boundTid === parseContinuityTicketRef(goal.ticketId)?.ticketId ? goal.ticketRunEpoch : undefined;
    for (const expEpoch of [parsedStepTk.declaredRunEpoch, step.ticketRunEpoch, goalEpoch, pinnedEpoch]) {
      if (expEpoch !== undefined && tk.runEpoch !== expEpoch) return { state: "failed", summary: `关联工单 '${boundTid}' 执行代次已变更（期望 ${expEpoch}，实际 ${tk.runEpoch}）。` };
    }
    if (!canAgentFollowOrControlTicketInDocs(st ?? ({} as never), asst, handoff?.grants, goal.owner, tk, goal.topicId, goal.conversationId)) return { state: "failed", summary: `负责人无权读取关联工单 '${boundTid}' 的执行结果。` };
    if (tk.status === "failed" || tk.status === "stopped" || tk.status === "closed") return { state: "failed", summary: tk.stoppedReason ?? tk.latestReport?.summary ?? `关联工单 '${boundTid}' 执行失败或已终止。` };
    if (tk.status !== "ready" || tk.latestReport?.state !== "ready") return { state: "blocked", summary: `关联工单 '${boundTid}' 当前状态为 ${tk.status}，尚无已完成报告。` };
    if (tk.finalRelay?.state === "withheld" || (tk.finalRelay && tk.finalRelay.runEpoch !== tk.runEpoch)) return { state: "blocked", summary: `关联工单 '${boundTid}' 最终回执尚未放行或代次不匹配。` };
    const tkAttIds = (tk.latestReport.attachments ?? []).map((a) => a.id), extraRefs = [...(step.evidenceIds ?? []), ...(step.assetIds ?? [])];
    const evVerifier = await buildHubWaveEvidenceVerifier({ ...opts, activeSource: opts.source, candidateIds: [`ticket:${tk.id}`, ...tkAttIds, ...extraRefs], ctx });
    const missingExtra = extraRefs.filter((r) => !evVerifier.isEvidenceReadable(r));
    if (missingExtra.length > 0) return { state: "failed", summary: `步骤 ${step.id} 附加证据不存在、不可读或超出步骤授权信息源：${missingExtra.join(", ")}`, criteria: customCritIds.map((cid) => ({ id: cid, result: "unverifiable" as const, gap: `证据无效：${missingExtra.join(", ")}` })) };
    const tkVer = evaluateWorkVerification({ ticket: tk, report: tk.latestReport, authorizationCurrent: true, isEvidenceReadable: evVerifier.isEvidenceReadable, readEvidenceText: evVerifier.readEvidenceText });
    if (tkVer.verdict !== "accepted") {
      return { state: tkVer.verdict === "rework" ? "failed" : "blocked", summary: tkVer.summary ?? `关联工单 '${boundTid}' 未通过结构化验收（${tkVer.verdict}）。`, criteria: customCritIds.map((cid) => ({ id: cid, result: tkVer.verdict === "rework" ? "failed" as const : "unverifiable" as const, gap: tkVer.summary })) };
    }
    return compact({ state: "ready" as const, summary: tk.latestReport.summary, deliverable: tk.latestReport.deliverable, criteria: evalCustomCrits([`ticket:${tk.id}`, ...extraRefs, ...tkAttIds], [...evVerifier.evidenceTexts]) });
  }
  const explicitRefs = [...(step.evidenceIds ?? []), ...(step.assetIds ?? [])];
  if (!explicitRefs.length) return { state: "blocked", summary: `步骤 ${step.id} 未绑定已完成工单且未提供真实持久化证据引用，保持等待核验。`, criteria: customCritIds.map((cid) => ({ id: cid, result: "unverifiable" as const, gap: "缺少真实工单回执或持久化证据引用。" })) };
  const evVerifier = await buildHubWaveEvidenceVerifier({ ...opts, activeSource: opts.source, candidateIds: explicitRefs, ctx });
  const missing = explicitRefs.filter((r) => !evVerifier.isEvidenceReadable(r));
  if (missing.length > 0) return { state: "failed", summary: `步骤 ${step.id} 引用的持久化证据不存在、已删除或超出当前步骤信息源 '${opts.source}'：${missing.join(", ")}`, criteria: customCritIds.map((cid) => ({ id: cid, result: "unverifiable" as const, gap: `证据不存在或无权访问：${missing.join(", ")}` })) };
  const summaries = [...evVerifier.evidenceTexts].map((t) => t.trim()).filter(Boolean);
  return compact({ state: "ready" as const, summary: summaries[0]?.slice(0, 400) || `已核验步骤 ${step.id} 的真实持久化证据（${explicitRefs.join(", ")}）`, deliverable: summaries.join("\n\n") || undefined, criteria: evalCustomCrits(explicitRefs, summaries) });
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
    if (p.status === "applying" && (!p.applyingByEntryId || p.applyingByEntryId <= (p.minConfirmEntryId ?? 0))) violations.push(`relProposal:${p.id}:unconfirmed_applying`);
  }
  return violations;
}
