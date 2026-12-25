import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import type { ConversationId, Harness, Tx } from "@earendil-works/pi-durable";
import type * as P from "@kulo/protocol";
import type { VerificationReceipt } from "@kulo/protocol";
import type { AssistantLedger } from "./assistant-ledger.js";
import { AssistantDoc } from "./assistant-state.js";
import { KuloHttpError } from "./core/errors.js";
import { compact } from "./core/validation.js";
import {
  assertAuthorizedSource, assertWavePrerequisitesCompleted, BACKUP_RESTORE_PAUSE_REASON, buildHubWaveEvidenceVerifier,
  bumpEpochInMemory, computeCombinedContinuityDigest, computeCombinedContinuityEpoch, computePersistedRecoveryCount,
  doesTextMatchGoalTarget, ensureGoalConvergenceState, evaluateStepAcceptance, evaluateWaveBarrier, GoalConvergenceDoc,
  hasExplicitGoalReconfirmIntent, hasPendingGoalExternalEffectInDoc, inspectLiveGoalAndSourceAuthInTx,
  isBatchReconfirmAllGoalsIntent, isLiveGoalAuthValidInTx, isPlanBackupFrozen, locateWaveAndStep, markAttemptHistoryOutcome,
  MAX_STEP_AUTO_RETRIES, measureRealGoalProgress, mkStepAttachment, NO_PROGRESS_CIRCUIT_BREAKER_THRESHOLD, readContinuityHighwater,
  runProductionHubWaveStep, syncContinuityHighwaterAfterCommit, verifyExternalEffectInHub, verifyForegroundUserEntryInTx,
  type CircuitBreakerTriggerKind, type ExecutedGoalWaveStep, type ExternalEffectVerificationOutcome,
  type FreezableCheckBackRecord, type FreezableGoalRecord, type FreezableWorkContinuityState, type GoalWave,
  type GoalWavePlan, type GoalWavePlanStatus, type GoalWaveStep, type GoalWaveStepStatus, type InFlightWaveStep,
  type ReservedGoalWaveStep, type StepRunnerOutput,
} from "./goal-convergence-helpers.js";
import { admitProactiveDeliveryInTx, allocateProactiveGenerationInTx, type ProactiveDeliveryRecord } from "./proactive-delivery.js";
import { computeWorkTargetAuthEpoch, resolveScheduleCallerFromState, scheduleAuthorityDenied } from "./schedule-authority.js";
import { isActiveSettingsConversation, SettingsAssistantDoc } from "./settings-doc.js";
import { KuloStateDoc } from "./state.js";
import { BuiltinMemoryDoc } from "./summary-source-doc.js";
import type { KuloUploadStore } from "./uploads.js";
import { advanceCheckBackGenerationInDoc, appendGoalCheckpointInDoc, assertGoalAuthorityCurrent, cleanContinuityRefs, cloneContinuity as clone, continuityUid, ensureWorkContinuityState, MAX_CHECKPOINT_SUMMARY_CHARS, normalizeContinuityTicketId, redactContinuitySummary, reqContinuityText, validateGoalCheckpoint, WorkContinuityDoc, type GoalRecord, type WorkContinuityDurableState } from "./work-continuity-doc.js";
import { ensureWorkHandoffState, lookupGrantAlias, WorkHandoffDoc } from "./work-handoff.js";
import { assertAuthorizationCapableSource, computeDeliverableRevision, detectUntrustedDelegationInjection, formatBoundEvidenceRef, sanitizeUntrustedDeliverableText, type RequiredVerificationCriterionInput, type VerificationContentSourceKind } from "./work-verification.js";

export * from "./goal-convergence-helpers.js";

async function loadConvergenceDocsInTx(tx: Tx) {
  const [doc, continuityDoc] = await Promise.all([tx.doc(GoalConvergenceDoc), tx.doc(WorkContinuityDoc)]);
  ensureGoalConvergenceState(doc); ensureWorkContinuityState(continuityDoc);
  return { doc, continuityDoc };
}

function pauseOpenCheckBacksInDoc(continuityDoc: WorkContinuityDurableState, reason: string, now: number, goalId?: string, markBackupFrozen = false): string[] {
  const pausedIds: string[] = [];
  for (const cb of Object.values(continuityDoc.checkBacks)) {
    if ((!goalId || cb.goalId === goalId) && (cb.status === "pending" || cb.status === "claimed")) {
      cb.status = "paused"; cb.pauseReason = reason; delete cb.pendingExecution;
      if (markBackupFrozen) (cb as FreezableCheckBackRecord).backupFrozen = true;
      advanceCheckBackGenerationInDoc(continuityDoc, cb); cb.revision += 1; cb.updatedAt = now; pausedIds.push(cb.id);
    } else if (markBackupFrozen && (!goalId || cb.goalId === goalId) && cb.status === "paused" && cb.pauseReason === BACKUP_RESTORE_PAUSE_REASON) {
      (cb as FreezableCheckBackRecord).backupFrozen = true;
    }
  }
  return pausedIds;
}

export interface CreateGoalWavePlanInput {
  goalId: string; authorizedSources: readonly string[]; sourceKind?: VerificationContentSourceKind;
  isSourceLive?: (source: string) => boolean | Promise<boolean>; stateDir?: string; now?: number;
  waves: ReadonlyArray<{ id?: string; title?: string; dependsOn?: readonly string[]; waveSteps: ReadonlyArray<{ id?: string; title: string; required?: boolean; primarySource: string; authorizedFallbackSources?: readonly string[]; ticketId?: string; ticketRunEpoch?: number; evidenceIds?: readonly string[]; assetIds?: readonly string[]; acceptanceText?: string; requiredCriteriaIds?: readonly string[]; externalEffectKey?: string }> }>;
}

export async function createGoalWavePlanInTx(tx: Tx, input: CreateGoalWavePlanInput): Promise<GoalWavePlan> {
  assertAuthorizationCapableSource(input.sourceKind ?? "user_entry", "创建多波次目标收敛计划");
  const [{ doc, continuityDoc }, stateDoc, memDoc] = await Promise.all([loadConvergenceDocsInTx(tx), tx.doc(KuloStateDoc), tx.doc(BuiltinMemoryDoc)]);
  const goal = continuityDoc.goals[input.goalId];
  if (!goal) throw new KuloHttpError(404, "goal_not_found", "目标记录不存在。");
  if (goal.status === "cancelled" || goal.status === "completed") throw new KuloHttpError(409, "goal_inactive", "已结束或已取消的 Goal 不可挂载波次计划。");
  const prevPlan = doc.plans[goal.id];
  if ((goal as FreezableGoalRecord).backupFrozen || (prevPlan && isPlanBackupFrozen(doc, prevPlan, memDoc.unverifiedReplica, goal))) {
    throw new KuloHttpError(409, "backup_restore_frozen", BACKUP_RESTORE_PAUSE_REASON);
  }
  if (hasPendingGoalExternalEffectInDoc(doc, goal.id)) throw new KuloHttpError(409, "external_effect_reconcile_required", "该目标存在状态未明的外部写入，完成外部对账前严禁重建或覆盖波次计划。");
  const authorizedSources = cleanContinuityRefs(input.authorizedSources);
  if (!authorizedSources.length || !input.waves.length) throw new KuloHttpError(400, "invalid_wave_plan", "波次计划必须声明授权信息源与至少 1 个波次。");
  for (const src of authorizedSources) {
    if (!(await isLiveGoalAuthValidInTx(tx, goal, { activeSource: src, isSourceLive: input.isSourceLive }))) throw scheduleAuthorityDenied(`目标授权或关联信息源 '${src}' 当前无效或未在线。`);
  }
  const pinnedTicketRunEpochs: Record<string, number> = {}, normGoalTid = normalizeContinuityTicketId(goal.ticketId);
  if (normGoalTid && stateDoc.tickets?.[normGoalTid]) pinnedTicketRunEpochs[normGoalTid] = goal.ticketRunEpoch ?? stateDoc.tickets[normGoalTid]!.runEpoch;
  const now = input.now ?? Date.now(), waveIds = new Set<string>(), waves: GoalWave[] = [];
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
      if (extKey) {
        const led = doc.externalEffects[extKey];
        if (led && (led.status === "in_flight" || led.status === "reconcile_required")) throw new KuloHttpError(409, "external_effect_reconcile_required", `外部副作用键 '${extKey}' 处于待对账态，禁止挂载新计划重放。`);
        if (led?.status === "applied") throw new KuloHttpError(409, "external_effect_already_applied", `外部副作用键 '${extKey}' 已生效，禁止重复挂载执行。`);
      }
      const normStepTid = normalizeContinuityTicketId(s.ticketId);
      const stepRunEpoch = s.ticketRunEpoch ?? (normStepTid ? stateDoc.tickets?.[normStepTid]?.runEpoch : undefined);
      if (normStepTid && stepRunEpoch !== undefined) pinnedTicketRunEpochs[normStepTid] = stepRunEpoch;
      if (normStepTid && !(await isLiveGoalAuthValidInTx(tx, goal, { step: { ticketId: normStepTid, ticketRunEpoch: stepRunEpoch }, activeSource: primarySource, isSourceLive: input.isSourceLive }))) {
        throw scheduleAuthorityDenied(`步骤 '${sid}' 关联工单 '${normStepTid}' 未获授权或代次已失效。`);
      }
      const evIds = cleanContinuityRefs(s.evidenceIds), asIds = cleanContinuityRefs(s.assetIds);
      waveSteps.push(compact({
        id: sid, title: reqContinuityText(s.title, "step.title", 200), required: s.required !== false,
        primarySource, authorizedFallbackSources: fallbacks, activeSource: primarySource, triedSources: [primarySource],
        ticketId: normStepTid, ticketRunEpoch: stepRunEpoch, evidenceIds: evIds.length ? evIds : undefined, assetIds: asIds.length ? asIds : undefined,
        acceptanceText: s.acceptanceText?.trim() || undefined, requiredCriteriaIds: cleanContinuityRefs(s.requiredCriteriaIds),
        externalEffectKey: extKey, status: "pending" as const, attemptCount: 0, reworkCount: 0, recoveryCount: 0, attemptHistory: [], verifiedEvidenceRefs: [],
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
  if (step.status === "reconcile_required" || hasPendingGoalExternalEffectInDoc(doc, goal.id)) throw new KuloHttpError(409, "reconcile_required", "存在状态未明的外部写入，完成对账前严禁换源重放。");
  if (plan.circuitBreaker?.triggered || plan.status === "blocked" || goal.status === "blocked") throw new KuloHttpError(409, "circuit_breaker_open", plan.circuitBreakerReason ?? "目标已触发无进展或安全熔断，停止自动重试。");
  assertGoalAuthorityCurrent(goal, { actorId: input.actorId ?? goal.owner });
  assertWavePrerequisitesCompleted(plan, wave);
  const candidate = assertAuthorizedSource(input.fallbackSource, plan.authorizedSources, "备用信息源");
  if (candidate !== step.primarySource && !step.authorizedFallbackSources.includes(candidate)) throw new KuloHttpError(403, "unauthorized_source_expansion", `步骤 '${step.id}' 未授权切换至信息源 '${candidate}'。`);
  if (!(await isLiveGoalAuthValidInTx(tx, goal, { plan, step, activeSource: candidate, isSourceLive: input.isSourceLive }))) throw scheduleAuthorityDenied(`备用信息源 '${candidate}' 或关联目标授权当前不可用。`);
  step.activeSource = candidate; if (!step.triedSources.includes(candidate)) step.triedSources.push(candidate);
  plan.updatedAt = input.now ?? Date.now(); bumpEpochInMemory(doc); return clone(step);
}

export interface ReserveGoalWaveStepInput {
  goalId: string; waveId: string; stepId: string; actorId?: string; fallbackSource?: string;
  ticketId?: string; evidenceIds?: readonly string[]; assetIds?: readonly string[];
  expectedGeneration?: number; expectedAuthEpoch?: string; externalEffectKey?: string;
  /** Ignored for budget accounting: Hub independently derives `recoveryCount` from persisted `attemptHistory`. */
  isRecoveryAttempt?: boolean; isSourceLive?: (source: string) => boolean | Promise<boolean>; stateDir?: string; now?: number;
}

export async function reserveGoalWaveStepInTx(tx: Tx, input: ReserveGoalWaveStepInput): Promise<ReservedGoalWaveStep> {
  const [{ doc, continuityDoc }, stateDoc, memDoc] = await Promise.all([loadConvergenceDocsInTx(tx), tx.doc(KuloStateDoc), tx.doc(BuiltinMemoryDoc)]);
  const goal = continuityDoc.goals[input.goalId], plan = doc.plans[input.goalId];
  if (!goal || !plan) throw new KuloHttpError(404, "wave_plan_not_found", "目标或波次计划不存在。");
  if (isPlanBackupFrozen(doc, plan, memDoc.unverifiedReplica, goal)) throw new KuloHttpError(409, "backup_restore_frozen", BACKUP_RESTORE_PAUSE_REASON);
  const { wave, step } = locateWaveAndStep(plan, input.waveId, input.stepId);
  const extKey = input.externalEffectKey?.trim() || step.externalEffectKey;
  if (hasPendingGoalExternalEffectInDoc(doc, goal.id) || (extKey && (doc.externalEffects[extKey]?.status === "in_flight" || doc.externalEffects[extKey]?.status === "reconcile_required"))) {
    throw new KuloHttpError(409, "external_effect_reconcile_required", "存在未完成外部状态对账的步骤或副作用键，禁止盲目启动或重放。");
  }
  if (extKey && doc.externalEffects[extKey]?.status === "applied") throw new KuloHttpError(409, "external_effect_already_applied", `外部副作用 '${extKey}' 已核实生效，严禁重复执行。`);
  if (plan.circuitBreaker?.triggered || plan.status === "blocked" || goal.status === "blocked") throw new KuloHttpError(409, "circuit_breaker_open", plan.circuitBreakerReason ?? "目标已触发无进展或安全熔断，停止自动重试。");
  if (goal.status !== "active" || plan.status !== "active") throw new KuloHttpError(409, "goal_not_active", `目标状态为 ${goal.status}/${plan.status}，不可预留执行。`);
  assertGoalAuthorityCurrent(goal, { expectedGeneration: input.expectedGeneration, expectedAuthEpoch: input.expectedAuthEpoch, actorId: input.actorId ?? goal.owner });
  assertWavePrerequisitesCompleted(plan, wave);
  if (step.status !== "pending" && step.status !== "rework_pending") throw new KuloHttpError(409, "step_not_reservable", `步骤 ${step.id} 状态为 ${step.status}，不可重复预留。`);
  if (input.ticketId?.trim()) {
    const boundTid = normalizeContinuityTicketId(input.ticketId);
    if (boundTid) {
      if (step.ticketId && step.ticketId !== boundTid) throw new KuloHttpError(409, "step_ticket_rebind_forbidden", "禁止覆盖步骤已绑定的工单 ID。");
      step.ticketId = boundTid; step.ticketRunEpoch ??= stateDoc.tickets?.[boundTid]?.runEpoch;
    }
  }
  if (input.evidenceIds?.length) step.evidenceIds = cleanContinuityRefs([...(step.evidenceIds ?? []), ...input.evidenceIds]);
  if (input.assetIds?.length) step.assetIds = cleanContinuityRefs([...(step.assetIds ?? []), ...input.assetIds]);
  if (input.fallbackSource?.trim()) {
    const candidate = assertAuthorizedSource(input.fallbackSource, plan.authorizedSources, "备用信息源");
    if (candidate !== step.primarySource && !step.authorizedFallbackSources.includes(candidate)) throw new KuloHttpError(403, "unauthorized_source_expansion", `步骤 '${step.id}' 未授权切换至信息源 '${candidate}'。`);
    step.activeSource = candidate; if (!step.triedSources.includes(candidate)) step.triedSources.push(candidate);
  }
  assertAuthorizedSource(step.activeSource, plan.authorizedSources);
  if (!(await isLiveGoalAuthValidInTx(tx, goal, { plan, step, activeSource: step.activeSource, isSourceLive: input.isSourceLive }))) throw scheduleAuthorityDenied("目标关联的会话、工单代次或连接器授权已失效。");
  const persistedRecoveries = Math.max(step.recoveryCount, computePersistedRecoveryCount(step, goal.generation));
  if (step.reworkCount + persistedRecoveries > MAX_STEP_AUTO_RETRIES) throw new KuloHttpError(409, "retry_budget_exhausted", "单委派链自动返工与恢复共享预算已耗尽，禁止跨层连乘重试。");
  step.recoveryCount = persistedRecoveries;
  const now = input.now ?? Date.now(), attemptNumber = step.attemptCount + 1;
  const reservation: InFlightWaveStep = compact({
    reservationId: continuityUid("rsv"), reservedGeneration: goal.generation, reservedAuthEpoch: goal.authEpoch,
    reservedBreakerEpoch: plan.breakerEpoch ?? 0, reservedPlanRevision: plan.planRevision,
    activeSource: step.activeSource, attemptNumber, externalEffectKey: extKey, reservedAt: now,
  });
  step.attemptHistory ??= [];
  step.attemptHistory.push({ attemptNumber, generation: goal.generation, reservationId: reservation.reservationId, activeSource: step.activeSource, reservedAt: now, outcome: "in_flight" });
  Object.assign(step, { attemptCount: attemptNumber, status: "in_flight" as const, inFlight: reservation });
  if (extKey) {
    const effTid = normalizeContinuityTicketId(step.ticketId ?? goal.ticketId);
    const effEpoch = step.ticketRunEpoch ?? (effTid === normalizeContinuityTicketId(goal.ticketId) ? goal.ticketRunEpoch : undefined) ?? (effTid ? plan.pinnedTicketRunEpochs?.[effTid] : undefined);
    doc.externalEffects[extKey] = compact({
      externalEffectKey: extKey, goalId: goal.id, goalGeneration: goal.generation, goalAuthEpoch: goal.authEpoch,
      planRevision: plan.planRevision, waveId: wave.id, stepId: step.id, reservationId: reservation.reservationId,
      reservedGeneration: goal.generation, reservedAuthEpoch: goal.authEpoch, activeSource: step.activeSource, source: step.activeSource,
      ticketId: effTid, ticketRunEpoch: effEpoch, topicId: goal.topicId, conversationId: goal.conversationId,
      status: "in_flight" as const, createdAt: doc.externalEffects[extKey]?.createdAt ?? now, updatedAt: now,
    });
  }
  if (wave.status === "pending") wave.status = "running";
  plan.updatedAt = now; bumpEpochInMemory(doc);
  return {
    goalId: goal.id, waveId: wave.id, stepId: step.id, planRevision: plan.planRevision,
    authorizedSources: [...plan.authorizedSources], authorizedFallbackSources: [...step.authorizedFallbackSources],
    requiredCriteriaIds: [...step.requiredCriteriaIds], acceptanceText: step.acceptanceText, reservation: clone(reservation),
  };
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
    const msg = redactContinuitySummary(redact(err instanceof Error ? err.message : String(err)), 400) || "步骤执行异常中止";
    const pendingEffects = reserved.reservation.externalEffectKey && effectAttempted ? [`unverified_external_effect:${reserved.reservation.externalEffectKey}`] : [];
    return compact({
      reserved, usedSource: curSource, triedSources: [...triedSources], state: "failed" as const,
      checkpointSummary: redactContinuitySummary(msg, MAX_CHECKPOINT_SUMMARY_CHARS - 32) || "步骤执行失败",
      effectVerified: reserved.reservation.externalEffectKey ? (effectAttempted ? false : undefined) : undefined,
      effectAttempted, authExpired: authExpired || undefined, pendingEffects, delegationInjectionIgnored: false,
      criteria: [], logicalEvidenceKeys: [], error: msg,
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
        if (err instanceof KuloHttpError && err.code === "unauthorized_source_expansion") throw err;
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
    const criteria: Array<RequiredVerificationCriterionInput & { rawEvidenceIds?: string[] }> = (rawOut?.criteria ?? []).map((c) => {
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
    throw err;
  }
}
export const executeGoalWaveParallel = (inputs: readonly ExecuteGoalWaveStepInput[]): Promise<ExecutedGoalWaveStep[]> =>
  Promise.all(inputs.map((item) => executeGoalWaveStep(item)));

async function tripCircuitBreakerInTx(
  tx: Tx, goal: GoalRecord, plan: GoalWavePlan, wave: GoalWave, step: GoalWaveStep,
  info: { kind: CircuitBreakerTriggerKind; missing: string; stepStatus: GoalWaveStepStatus; now: number },
): Promise<ProactiveDeliveryRecord | undefined> {
  const reason = `双层熔断已触发（停在波次 ${wave.id} / 步骤 ${step.id}）：缺少前提 — ${info.missing}`;
  step.status = info.stepStatus; wave.status = "blocked"; plan.status = "blocked";
  plan.breakerEpoch = (plan.breakerEpoch ?? 0) + 1; plan.circuitBreakerReason = reason;
  const continuityDoc = await tx.doc(WorkContinuityDoc), prevNoProg = goal.consecutiveNoProgress;
  pauseOpenCheckBacksInDoc(continuityDoc, reason, info.now, goal.id);
  appendGoalCheckpointInDoc(continuityDoc, { goalId: goal.id, summary: redactContinuitySummary(reason, MAX_CHECKPOINT_SUMMARY_CHARS - 16), madeProgress: true, status: "blocked", now: info.now });
  goal.consecutiveNoProgress = prevNoProg; goal.status = "blocked";
  if (plan.circuitBreaker?.notifiedOnce) return undefined;
  const wakeId = `goal-cb:${goal.id}:p${plan.planRevision}`;
  const delivery = await admitProactiveDeliveryInTx(tx, {
    wakeId, target: goal.topicId, conversationId: goal.conversationId, generation: await allocateProactiveGenerationInTx(tx, wakeId, goal.topicId),
    track: "requested", situationId: wakeId, situationKey: `goal-cb:${goal.id}`, sourceApp: "kulo:goal-convergence", sourceLabel: "Kulo",
    title: `目标受阻需确认：${goal.assistantDistillation.slice(0, 80)}`, summary: reason, preExistingOwed: true, ruleIds: [],
    requestId: `kulo:goal-cb:${goal.id}:${plan.planRevision}`, reviewOutcome: "blocked", disposition: "deliver", deliveryStatus: "owed",
    outcomeReason: info.kind, createdAt: info.now, updatedAt: info.now,
  });
  plan.circuitBreaker = {
    triggered: true, triggerKind: info.kind, reason, waveId: wave.id, stepId: step.id,
    missingPrerequisite: info.missing, consecutiveNoProgress: goal.consecutiveNoProgress,
    triggeredAt: info.now, notifiedOnce: true, blockedDeliveryKey: delivery.key,
  };
  return clone(delivery);
}

export interface SettleGoalWaveStepInput {
  goalId: string; waveId: string; stepId: string; reservationId: string; executed: Omit<ExecutedGoalWaveStep, "reserved">; authExpired?: boolean;
  isEvidenceReadable?: (idOrRef: string) => boolean; readEvidenceText?: (assetId: string) => string | undefined;
  isSourceLive?: (source: string) => boolean | Promise<boolean>; stateDir?: string; now?: number;
}
export interface SettleGoalWaveStepResult {
  outcome: "accepted" | "rework_scheduled" | "wave_waiting" | "circuit_broken" | "reconcile_required" | "discarded_stale_generation";
  madeProgress: boolean; waveCompleted: boolean; goalCompleted: boolean; receipt?: VerificationReceipt;
  circuitBreakerReason?: string; blockedDelivery?: ProactiveDeliveryRecord; goal: GoalRecord; plan: GoalWavePlan;
}

export async function settleGoalWaveStepInTx(tx: Tx, input: SettleGoalWaveStepInput): Promise<SettleGoalWaveStepResult> {
  const [{ doc, continuityDoc }, memDoc] = await Promise.all([loadConvergenceDocsInTx(tx), tx.doc(BuiltinMemoryDoc)]);
  const now = input.now ?? Date.now(), goal = continuityDoc.goals[input.goalId], plan = doc.plans[input.goalId];
  if (!goal || !plan) throw new KuloHttpError(404, "wave_plan_not_found", "目标或波次计划不存在。");
  const { wave, step } = locateWaveAndStep(plan, input.waveId, input.stepId), inFlight = step.inFlight;
  if (!inFlight || inFlight.reservationId !== input.reservationId) throw new KuloHttpError(409, "stale_step_reservation", "步骤预留凭据不存在或已失效。");
  const isStepSrcAllowed = (s: string) => plan.authorizedSources.includes(s) && (s === step.primarySource || step.authorizedFallbackSources.includes(s));
  const usedSource = isStepSrcAllowed(input.executed.usedSource) ? input.executed.usedSource : inFlight.activeSource;
  const illegalSource = !isStepSrcAllowed(input.executed.usedSource) || input.executed.triedSources.some((s) => !isStepSrcAllowed(s));
  const extKey = inFlight.externalEffectKey;
  const updateExtLedger = (st: "reconcile_required" | "applied" | "not_applied", reason?: string) => {
    if (!extKey || !doc.externalEffects[extKey]) return;
    Object.assign(doc.externalEffects[extKey]!, {
      status: st, updatedAt: now, ...(st === "applied" ? { verifiedSummary: input.executed.checkpointSummary, verifiedAssetId: input.executed.assetId } : {}),
      ...(reason ? { lastReason: reason } : {}),
    });
  };
  const settleBreaker = async (
    outcome: "circuit_broken" | "reconcile_required", kind: CircuitBreakerTriggerKind,
    missing: string, stepStatus: GoalWaveStepStatus, madeProgress: boolean, receipt?: VerificationReceipt,
  ): Promise<SettleGoalWaveStepResult> => {
    markAttemptHistoryOutcome(step, inFlight.reservationId, outcome, now);
    const blockedDelivery = await tripCircuitBreakerInTx(tx, goal, plan, wave, step, { kind, missing, stepStatus, now });
    plan.updatedAt = now; bumpEpochInMemory(doc);
    return compact({ outcome, madeProgress, waveCompleted: false, goalCompleted: false, receipt, circuitBreakerReason: plan.circuitBreakerReason, blockedDelivery, goal: clone(goal), plan: clone(plan) });
  };
  if (goal.status === "cancelled" || goal.generation !== inFlight.reservedGeneration || goal.authEpoch !== inFlight.reservedAuthEpoch
      || (inFlight.reservedPlanRevision !== undefined && plan.planRevision !== inFlight.reservedPlanRevision)) {
    if (extKey) updateExtLedger(input.executed.effectVerified === true ? "applied" : (input.executed.effectAttempted === false ? "not_applied" : "reconcile_required"));
    markAttemptHistoryOutcome(step, inFlight.reservationId, "stale_generation", now);
    delete step.inFlight;
    if (step.status === "in_flight") step.status = goal.status === "cancelled" ? "paused" : (extKey && input.executed.effectVerified !== true && input.executed.effectAttempted !== false ? "reconcile_required" : "pending");
    plan.updatedAt = now; bumpEpochInMemory(doc);
    return { outcome: "discarded_stale_generation", madeProgress: false, waveCompleted: false, goalCompleted: false, goal: clone(goal), plan: clone(plan) };
  }
  const breakerAlreadyTripped = Boolean(plan.circuitBreaker?.triggered || plan.status === "blocked" || goal.status === "blocked" || (inFlight.reservedBreakerEpoch !== undefined && (plan.breakerEpoch ?? 0) !== inFlight.reservedBreakerEpoch));
  if (illegalSource || input.authExpired || input.executed.authExpired || isPlanBackupFrozen(doc, plan, memDoc.unverifiedReplica, goal)
      || !(await isLiveGoalAuthValidInTx(tx, goal, { plan, step, activeSource: usedSource, isSourceLive: input.isSourceLive }))) {
    if (extKey) updateExtLedger(input.executed.effectVerified === true ? "applied" : (input.executed.effectAttempted === false ? "not_applied" : "reconcile_required"), "auth_expired");
    delete step.inFlight;
    return settleBreaker("circuit_broken", "auth_expired", illegalSource ? "检测到超出原始授权域的信息源切换" : `授权已失效或被撤回（source=${usedSource}）`, "blocked", false);
  }
  step.activeSource = usedSource;
  for (const s of input.executed.triedSources) if (isStepSrcAllowed(s) && !step.triedSources.includes(s)) step.triedSources.push(s);
  const extPending = Boolean(extKey && input.executed.effectVerified !== true && input.executed.effectAttempted !== false);
  const pendingEffects = [...input.executed.pendingEffects, ...(extPending ? [`unverified_external_effect:${extKey}`] : [])];
  const receipt = evaluateStepAcceptance({
    goal, plan, waveId: wave.id, step, attemptNumber: inFlight.attemptNumber, usedSource,
    state: input.executed.state, summary: input.executed.checkpointSummary, deliverable: input.executed.deliverableText,
    assetId: input.executed.assetId, explicitCriteria: input.executed.criteria, pendingEffects,
    isEvidenceReadable: input.isEvidenceReadable, readEvidenceText: input.readEvidenceText, now,
  });
  step.latestReceipt = receipt;
  if (pendingEffects.length > 0) {
    inFlight.effectVerified = false; updateExtLedger("reconcile_required", pendingEffects.join(", "));
    return settleBreaker("reconcile_required", "unknown_external_effect", `未知外部写入结果待对账（${pendingEffects.join(", ")}）`, "reconcile_required", false, receipt);
  }
  if (extKey) updateExtLedger(input.executed.effectVerified === true ? "applied" : "not_applied");
  delete step.inFlight;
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
  const madeProgress = measureRealGoalProgress(plan, wave, step, receipt, input.executed, input.isEvidenceReadable);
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

export async function freezeOnBackupRestoreInTx(
  tx: Tx, input: { highwaterMaxEpoch?: number; markGlobalFrozen?: boolean; stateDir?: string; now?: number } = {},
): Promise<{ frozenGoalIds: string[]; frozenPlanIds: string[]; frozenCheckBackIds: string[] }> {
  const [{ doc, continuityDoc }, handoffDoc] = await Promise.all([loadConvergenceDocsInTx(tx), tx.doc(WorkHandoffDoc)]);
  ensureWorkHandoffState(handoffDoc);
  const now = input.now ?? Date.now(), frozenGoalIds: string[] = [], frozenPlanIds: string[] = [];
  delete doc.reconfirmedGoalIds; delete doc.consumedGoalReconfirmEntries;
  for (const plan of Object.values(doc.plans)) {
    if (plan.status === "completed" || plan.status === "cancelled") continue;
    const preserveBreaker = Boolean(plan.circuitBreaker?.triggered && plan.circuitBreaker.triggerKind !== "unknown_external_effect");
    let hasUnknownEffect = false;
    for (const w of plan.waves) if (w.status !== "completed") {
      for (const s of w.waveSteps) if (s.status !== "accepted" && s.status !== "failed") {
        const extKey = s.inFlight?.externalEffectKey ?? (s.status === "reconcile_required" ? s.externalEffectKey : undefined);
        if (s.status === "reconcile_required" || (extKey && !s.inFlight?.effectVerified)) {
          s.status = "reconcile_required"; hasUnknownEffect = true;
          if (extKey && doc.externalEffects[extKey]?.status === "in_flight") { doc.externalEffects[extKey]!.status = "reconcile_required"; doc.externalEffects[extKey]!.updatedAt = now; }
        } else if (!preserveBreaker) { markAttemptHistoryOutcome(s, s.inFlight?.reservationId, "backup_frozen_reset", now); delete s.inFlight; s.status = "paused"; }
      }
      if (!preserveBreaker) w.status = hasUnknownEffect ? "blocked" : "paused";
    }
    delete plan.reconfirmedByEntryId; plan.backupFrozen = true;
    if (!preserveBreaker) Object.assign(plan, { status: (hasUnknownEffect ? "blocked" : "paused") as GoalWavePlanStatus, pauseReason: BACKUP_RESTORE_PAUSE_REASON, updatedAt: now });
    else plan.updatedAt = now;
    frozenPlanIds.push(plan.goalId);
  }
  const latestByConv = new Map<number, number>();
  const getLatestEid = async (cid: number): Promise<number> => {
    if (cid <= 0 || typeof tx.latestEntryId !== "function") return 0;
    if (latestByConv.has(cid)) return latestByConv.get(cid)!;
    const eid = Number((await tx.latestEntryId(cid as ConversationId).catch(() => 0)) ?? 0);
    latestByConv.set(cid, eid); return eid;
  };
  doc.frozenAfterEntryIdByConv ??= {};
  for (const goal of Object.values(continuityDoc.goals)) {
    if (goal.status === "active" || goal.status === "waiting" || (goal.status === "paused" && (goal as FreezableGoalRecord).backupFrozen)) {
      const fGoal = goal as FreezableGoalRecord, freezeEid = await getLatestEid(goal.conversationId);
      delete fGoal.reconfirmedByEntryId; goal.status = "paused"; fGoal.backupFrozen = true; fGoal.frozenAfterEntryId = freezeEid;
      fGoal.frozenAtGeneration = goal.generation; fGoal.frozenReason = BACKUP_RESTORE_PAUSE_REASON;
      if (input.highwaterMaxEpoch !== undefined) fGoal.frozenHighwaterEpoch = input.highwaterMaxEpoch;
      doc.frozenAfterEntryIdByConv[String(goal.conversationId)] = freezeEid;
      goal.revision += 1; goal.updatedAt = now; frozenGoalIds.push(goal.id);
    }
  }
  const frozenCheckBackIds = pauseOpenCheckBacksInDoc(continuityDoc, BACKUP_RESTORE_PAUSE_REASON, now, undefined, true);
  let frozenWakeCount = 0;
  for (const [wk, w] of Object.entries(handoffDoc.pendingWakes ?? {})) {
    if (w && w.status !== "dispatched") { w.status = "pending"; delete w.dispatchLeaseId; delete w.dispatchClaimedAt; doc.frozenPendingWakes ??= {}; doc.frozenPendingWakes[wk] = clone(w); frozenWakeCount++; }
  }
  if (frozenWakeCount > 0) handoffDoc.grantRevisionSeq = (handoffDoc.grantRevisionSeq ?? 0) + 1;
  const shouldMarkGlobal = input.markGlobalFrozen !== false || frozenGoalIds.length > 0 || frozenPlanIds.length > 0 || frozenCheckBackIds.length > 0 || frozenWakeCount > 0;
  if (shouldMarkGlobal) { doc.backupFrozen = true; doc.backupFreezeReason = BACKUP_RESTORE_PAUSE_REASON; (continuityDoc as FreezableWorkContinuityState).backupRestoreFrozen = true; }
  if (frozenGoalIds.length || frozenCheckBackIds.length || shouldMarkGlobal) continuityDoc.revision += 1;
  if (input.highwaterMaxEpoch !== undefined && Number.isSafeInteger(input.highwaterMaxEpoch)) {
    const otherEpochs = continuityDoc.revision + ((continuityDoc as FreezableWorkContinuityState).mutationEpoch ?? 0) + (handoffDoc.grantRevisionSeq ?? 0);
    doc.committedEpoch = Math.max(doc.committedEpoch, Math.max(0, input.highwaterMaxEpoch - otherEpochs));
  }
  bumpEpochInMemory(doc);
  return { frozenGoalIds, frozenPlanIds, frozenCheckBackIds };
}

export interface ReconcileGoalConvergenceOptions {
  stateDir: string; unverifiedReplica?: boolean; now?: number;
  assistantLedger?: AssistantLedger; uploads?: KuloUploadStore; redact?: (s: string) => string;
  isEvidenceReadable?: (idOrRef: string) => boolean; readEvidenceText?: (assetId: string) => string | undefined;
  isSourceLive?: (source: string) => boolean | Promise<boolean>;
  verifyExternalEffect?: (probe: { goalId: string; waveId: string; stepId: string; externalEffectKey: string; reservedGeneration: number; reservedAuthEpoch: string }) => Promise<ExternalEffectVerificationOutcome>;
}
export interface ReconcileGoalConvergenceResult {
  mode: "normal_restart" | "backup_restore_frozen"; frozenGoalIds: string[]; frozenCheckBackIds: string[];
  reconciledEffects: Array<{ goalId: string; waveId: string; stepId: string; externalEffectKey: string; outcome: "applied" | "not_applied" | "unknown_blocked" }>;
}

export async function reconcileGoalConvergenceOnStartup(
  harness: Harness, options: ReconcileGoalConvergenceOptions, ctx: Context = BG,
): Promise<ReconcileGoalConvergenceResult> {
  const now = options.now ?? Date.now(), highwater = readContinuityHighwater(options.stateDir);
  type Probe = { goalId: string; waveId: string; stepId: string; externalEffectKey: string; reservedGeneration: number; reservedAuthEpoch: string };
  const stage1 = await harness.commit(async (tx) => {
    const [{ doc, continuityDoc }, handoffDoc, memDoc] = await Promise.all([loadConvergenceDocsInTx(tx), tx.doc(WorkHandoffDoc), tx.doc(BuiltinMemoryDoc)]);
    ensureWorkHandoffState(handoffDoc);
    if (options.unverifiedReplica) doc.unverifiedReplica = true;
    const liveEpoch = computeCombinedContinuityEpoch(doc, continuityDoc, handoffDoc), liveDigest = computeCombinedContinuityDigest(doc, continuityDoc, handoffDoc);
    const rolledBack = highwater.corrupted || liveEpoch < highwater.maxEpoch || (highwater.maxEpoch > 0 && Boolean(highwater.lastStateDigest) && liveEpoch === highwater.maxEpoch && liveDigest !== highwater.lastStateDigest);
    if (rolledBack || Boolean(options.unverifiedReplica || doc.unverifiedReplica || (memDoc.unverifiedReplica && !doc.backupFrozen))) {
      const frozen = await freezeOnBackupRestoreInTx(tx, { highwaterMaxEpoch: highwater.corrupted ? liveEpoch : highwater.maxEpoch, now });
      return { mode: "backup_restore_frozen" as const, ...frozen, probes: [] as Probe[] };
    }
    const probes: Probe[] = [], seenProbeKeys = new Set<string>();
    let dirty = false;
    for (const plan of Object.values(doc.plans)) if (plan.status === "active" || plan.status === "blocked" || plan.status === "paused") {
      for (const w of plan.waves) for (const s of w.waveSteps) {
        const extKey = s.inFlight?.externalEffectKey ?? (s.status === "reconcile_required" ? s.externalEffectKey : undefined);
        if ((s.status === "in_flight" || s.status === "reconcile_required") && extKey && !s.inFlight?.effectVerified) {
          s.status = "reconcile_required"; dirty = true;
          if (doc.externalEffects[extKey]) { doc.externalEffects[extKey]!.status = "reconcile_required"; doc.externalEffects[extKey]!.updatedAt = now; }
          seenProbeKeys.add(extKey);
          probes.push({ goalId: plan.goalId, waveId: w.id, stepId: s.id, externalEffectKey: extKey, reservedGeneration: s.inFlight?.reservedGeneration ?? 1, reservedAuthEpoch: s.inFlight?.reservedAuthEpoch ?? "" });
        } else if (s.status === "in_flight" && !extKey) {
          markAttemptHistoryOutcome(s, s.inFlight?.reservationId, "interrupted_reset", now);
          delete s.inFlight; s.status = s.reworkCount > 0 ? "rework_pending" : "pending"; dirty = true;
        }
      }
    }
    for (const eff of Object.values(doc.externalEffects)) {
      if ((eff.status === "in_flight" || eff.status === "reconcile_required") && !seenProbeKeys.has(eff.externalEffectKey)) {
        eff.status = "reconcile_required"; eff.updatedAt = now; dirty = true;
        probes.push({ goalId: eff.goalId, waveId: eff.waveId, stepId: eff.stepId, externalEffectKey: eff.externalEffectKey, reservedGeneration: eff.reservedGeneration, reservedAuthEpoch: eff.reservedAuthEpoch });
      }
    }
    if (dirty) bumpEpochInMemory(doc);
    return { mode: "normal_restart" as const, frozenGoalIds: [] as string[], frozenCheckBackIds: [] as string[], probes };
  }, ctx);
  await syncContinuityHighwaterAfterCommit(harness, options.stateDir, now, ctx);
  if (stage1.mode === "backup_restore_frozen" || !stage1.probes.length) return { mode: stage1.mode, frozenGoalIds: stage1.frozenGoalIds, frozenCheckBackIds: stage1.frozenCheckBackIds, reconciledEffects: [] };
  const reconciledEffects: ReconcileGoalConvergenceResult["reconciledEffects"] = [];
  for (const p of stage1.probes) {
    let verified: ExternalEffectVerificationOutcome = { status: "unknown", reason: "未提供外部状态核验钩子" };
    if (options.verifyExternalEffect) {
      try { verified = await options.verifyExternalEffect(p); }
      catch (err) { verified = { status: "unknown", reason: err instanceof Error ? err.message : String(err) }; }
    }
    const [snapConv, snapCont] = await Promise.all([harness.snapshot(GoalConvergenceDoc, ctx), harness.snapshot(WorkContinuityDoc, ctx)]);
    const snapStep = snapConv?.plans[p.goalId]?.waves.find((w) => w.id === p.waveId)?.waveSteps.find((s) => s.id === p.stepId);
    const snapGoal = snapCont?.goals[p.goalId];
    const autoVerifier = !options.isEvidenceReadable && verified.status === "applied" && options.assistantLedger && options.uploads && snapStep && snapGoal && snapGoal.status !== "cancelled" && snapGoal.status !== "completed"
      ? await buildHubWaveEvidenceVerifier({
          harness, assistantLedger: options.assistantLedger, uploads: options.uploads, goalId: p.goalId, waveId: p.waveId, stepId: p.stepId,
          conversationId: snapGoal.conversationId, activeSource: snapStep.activeSource, isSourceLive: options.isSourceLive,
          candidateIds: [...(verified.assetId ? [verified.assetId] : []), ...(verified.criteria ?? []).flatMap((c) => c.evidenceIds ?? []), ...(snapStep.evidenceIds ?? []), ...(snapStep.assetIds ?? [])],
          redact: options.redact ?? ((s) => s), ctx,
        }) : undefined;
    const outcome = await harness.commit(async (tx) => {
      const [{ doc, continuityDoc }, stateDoc, memDoc] = await Promise.all([loadConvergenceDocsInTx(tx), tx.doc(KuloStateDoc), tx.doc(BuiltinMemoryDoc)]);
      const goal = continuityDoc.goals[p.goalId], plan = doc.plans[p.goalId], led = doc.externalEffects[p.externalEffectKey];
      const outKind = verified.status === "applied" ? ("applied" as const) : verified.status === "not_applied" ? ("not_applied" as const) : ("unknown_blocked" as const);
      if (!goal || !plan) {
        if (led) { led.status = verified.status === "applied" ? "applied" : verified.status === "not_applied" ? "not_applied" : "reconcile_required"; led.updatedAt = now; bumpEpochInMemory(doc); }
        return outKind;
      }
      let wave: GoalWave | undefined, step: GoalWaveStep | undefined;
      try { ({ wave, step } = locateWaveAndStep(plan, p.waveId, p.stepId)); } catch { /* step absent */ }
      if (goal.status === "cancelled" || goal.status === "completed") {
        if (led) {
          Object.assign(led, {
            status: verified.status === "applied" ? ("applied" as const) : verified.status === "not_applied" ? ("not_applied" as const) : ("reconcile_required" as const),
            ...(verified.status === "applied" ? { verifiedSummary: redactContinuitySummary(verified.summary ?? `已结束/已取消目标审计记录外部动作 ${p.externalEffectKey} 已生效`, 300), verifiedAssetId: verified.assetId } : {}),
            ...(verified.status === "unknown" && verified.reason ? { lastReason: verified.reason } : {}), updatedAt: now,
          });
        }
        if (step) {
          markAttemptHistoryOutcome(step, step.inFlight?.reservationId, "stale_generation", now);
          delete step.inFlight;
          if (goal.status === "cancelled" && step.status !== "accepted" && step.status !== "failed") step.status = "paused";
        }
        if (goal.status === "cancelled" && plan.status !== "cancelled") { plan.status = "cancelled"; plan.updatedAt = now; }
        bumpEpochInMemory(doc); return outKind;
      }
      const stillBackupFrozen = Boolean(plan.backupFrozen || (goal as FreezableGoalRecord).backupFrozen || isPlanBackupFrozen(doc, plan, memDoc.unverifiedReplica, goal));
      if (verified.status === "not_applied") {
        if (led) { led.status = "not_applied"; led.updatedAt = now; }
        if (step && wave) {
          markAttemptHistoryOutcome(step, step.inFlight?.reservationId, "interrupted_reset", now);
          delete step.inFlight; step.status = stillBackupFrozen ? "paused" : (step.reworkCount > 0 ? "rework_pending" : "pending");
          if (!plan.circuitBreaker || plan.circuitBreaker.triggerKind === "unknown_external_effect") {
            delete plan.circuitBreaker; delete plan.circuitBreakerReason;
            plan.status = stillBackupFrozen ? "paused" : "active";
            if (goal.status === "blocked") goal.status = stillBackupFrozen ? "paused" : "active";
          }
          if (wave.status === "blocked" && !plan.circuitBreaker) wave.status = stillBackupFrozen ? "paused" : "running";
        }
        bumpEpochInMemory(doc); return "not_applied" as const;
      }
      if (verified.status === "applied") {
        const sum = redactContinuitySummary(verified.summary ?? `崩溃对账确认外部写入 ${p.externalEffectKey} 已生效`, 300);
        if (led) Object.assign(led, { status: "applied" as const, verifiedSummary: sum, verifiedAssetId: verified.assetId, updatedAt: now });
        if (!step || !wave) { bumpEpochInMemory(doc); return "applied" as const; }
        const srcLive = options.isSourceLive ? Boolean(await options.isSourceLive(step.activeSource)) : true;
        const liveAuth = await inspectLiveGoalAndSourceAuthInTx(tx, goal, { plan, step, activeSource: step.activeSource, isSourceLive: () => srcLive });
        const staleOrRevoked = goal.generation !== p.reservedGeneration || Boolean(p.reservedAuthEpoch && goal.authEpoch !== p.reservedAuthEpoch)
          || Boolean(led?.planRevision !== undefined && plan.planRevision !== led.planRevision) || !liveAuth.goalValid || !liveAuth.sourceValid || !srcLive;
        const boundTid = normalizeContinuityTicketId(step.ticketId), boundTk = boundTid ? stateDoc.tickets?.[boundTid] : undefined;
        const boundTkNotReady = Boolean(boundTid && (!boundTk || boundTk.status !== "ready" || boundTk.latestReport?.state !== "ready"));
        delete step.inFlight;
        if (staleOrRevoked || boundTkNotReady) {
          markAttemptHistoryOutcome(step, undefined, "circuit_broken", now);
          const why = !srcLive || !liveAuth.sourceValid ? `信息源 '${step.activeSource}' 离线或授权已失效` : boundTkNotReady ? `关联工单 '${boundTid}' 未处于就绪终态` : "启动对账期间目标或关联工单代次授权已失效";
          step.lastError = `外部动作 ${p.externalEffectKey} 已生效，但${why}，需人工确认`;
          await tripCircuitBreakerInTx(tx, goal, plan, wave, step, { kind: "auth_expired", missing: step.lastError, stepStatus: "blocked", now });
          bumpEpochInMemory(doc); return "applied" as const;
        }
        const priorHardBreaker = Boolean(plan.circuitBreaker?.triggered && plan.circuitBreaker.triggerKind !== "unknown_external_effect");
        const tid = `${goal.id}:${wave.id}:${step.id}`, ep = Math.max(1, step.attemptCount);
        const rep: P.WorkerReportRecord = compact({ state: "ready" as const, summary: sum, deliverable: verified.deliverable, attachments: verified.assetId ? [mkStepAttachment(verified.assetId, step.id)] : undefined, at: now });
        const dRev = computeDeliverableRevision({ id: tid, runEpoch: ep, latestReport: rep }, rep);
        const explicitCriteria = (verified.criteria ?? []).map((c) => {
          const rawEids = [...(c.evidenceIds ?? [])].map((x) => x.trim()).filter(Boolean);
          const bound = rawEids.map((eid) => formatBoundEvidenceRef("criterion", tid, ep, plan.planRevision, dRev, eid));
          return compact({ id: c.id, result: c.result, evidenceRefs: [...bound, ...(c.evidenceRefs ?? [])], rawEvidenceIds: rawEids.length ? rawEids : undefined, trustLevel: "untrusted" as const, gap: c.gap });
        });
        const receipt = evaluateStepAcceptance({
          goal, plan, waveId: wave.id, step, attemptNumber: ep, usedSource: step.activeSource, state: "ready",
          summary: sum, deliverable: verified.deliverable, assetId: verified.assetId, explicitCriteria, pendingEffects: [],
          isEvidenceReadable: options.isEvidenceReadable ?? autoVerifier?.isEvidenceReadable, readEvidenceText: options.readEvidenceText ?? autoVerifier?.readEvidenceText, now,
        });
        step.latestReceipt = receipt;
        if (!priorHardBreaker && plan.circuitBreaker?.triggerKind === "unknown_external_effect") { delete plan.circuitBreaker; delete plan.circuitBreakerReason; }
        if (receipt.verdict === "accepted" && !priorHardBreaker) {
          markAttemptHistoryOutcome(step, undefined, "accepted", now);
          Object.assign(step, { status: "accepted" as const, checkpointSummary: sum, assetId: verified.assetId, deliverableRevision: receipt.deliverableRevision, verifiedEvidenceRefs: receipt.criteria.flatMap((c) => c.evidenceRefs) });
          delete step.lastError;
          const { waveCompleted, goalCompleted } = evaluateWaveBarrier(plan, wave);
          if (!waveCompleted && wave.status === "blocked" && !plan.circuitBreaker) wave.status = stillBackupFrozen ? "paused" : "running";
          if (!goalCompleted && !plan.circuitBreaker) plan.status = stillBackupFrozen ? "paused" : "active";
          appendGoalCheckpointInDoc(continuityDoc, { goalId: goal.id, summary: sum, assetId: verified.assetId, madeProgress: true, status: goalCompleted ? "completed" : (stillBackupFrozen ? "paused" : "active"), now });
        } else {
          markAttemptHistoryOutcome(step, undefined, "circuit_broken", now);
          step.lastError = receipt.summary ?? plan.circuitBreakerReason ?? `外部动作 ${p.externalEffectKey} 已生效，但其余验收条件尚未满足`;
          await tripCircuitBreakerInTx(tx, goal, plan, wave, step, { kind: priorHardBreaker ? plan.circuitBreaker!.triggerKind : "consecutive_no_progress", missing: step.lastError, stepStatus: "blocked", now });
        }
        bumpEpochInMemory(doc); return "applied" as const;
      }
      if (led) Object.assign(led, { status: "reconcile_required" as const, lastReason: verified.reason, updatedAt: now });
      if (step && wave) {
        await tripCircuitBreakerInTx(tx, goal, plan, wave, step, {
          kind: "unknown_external_effect", missing: `外部动作 ${p.externalEffectKey} 状态不明（${verified.reason ?? "无法核实外部是否已生效"}），已禁止盲目重放`, stepStatus: "reconcile_required", now,
        });
      }
      bumpEpochInMemory(doc); return "unknown_blocked" as const;
    }, ctx);
    await syncContinuityHighwaterAfterCommit(harness, options.stateDir, now, ctx);
    reconciledEffects.push({ goalId: p.goalId, waveId: p.waveId, stepId: p.stepId, externalEffectKey: p.externalEffectKey, outcome });
  }
  return { mode: "normal_restart", frozenGoalIds: [], frozenCheckBackIds: [], reconciledEffects };
}

export async function reconfirmRestoredGoalInTx(
  tx: Tx, input: { goalId: string; confirmedByEntryId: number; resumeCheckBackDueAt?: number; isSourceLive?: (source: string) => boolean | Promise<boolean>; stateDir?: string; now?: number },
): Promise<{ goal: GoalRecord; plan?: GoalWavePlan }> {
  const verifiedEntry = await verifyForegroundUserEntryInTx(tx, undefined, input.confirmedByEntryId, "重确认恢复旧备份后的历史目标");
  const [{ doc, continuityDoc }, stateDoc, asstDoc, handoffDoc, memDoc] = await Promise.all([
    loadConvergenceDocsInTx(tx), tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(WorkHandoffDoc), tx.doc(BuiltinMemoryDoc),
  ]);
  ensureWorkHandoffState(handoffDoc);
  const goal = continuityDoc.goals[input.goalId] as FreezableGoalRecord | undefined;
  if (!goal) throw new KuloHttpError(404, "goal_not_found", "目标记录不存在。");
  if (verifiedEntry.conversationId !== goal.conversationId) throw scheduleAuthorityDenied("禁止跨会话确认恢复旧备份后的历史目标。");
  if (!hasExplicitGoalReconfirmIntent(verifiedEntry.text, goal.id, goal)) throw scheduleAuthorityDenied("用户消息未包含明确的恢复或解冻该目标的正向确认意图，拒绝解冻。");
  if (goal.status === "completed" || goal.status === "cancelled") throw new KuloHttpError(409, "goal_not_restorable", "已结束或已取消的 Goal 严禁通过恢复重确认复活。");
  const now = input.now ?? Date.now(), plan = doc.plans[goal.id];
  if (hasPendingGoalExternalEffectInDoc(doc, goal.id)) throw new KuloHttpError(409, "external_effect_reconcile_required", "该目标仍存在未完成对账的外部写入步骤，请先完成外部对账。");
  const resolvedExtOnlyBreaker = Boolean(goal.backupFrozen && plan?.circuitBreaker?.triggerKind === "unknown_external_effect");
  if ((goal.status === "blocked" && !resolvedExtOnlyBreaker) || (plan?.circuitBreaker?.triggered && plan.circuitBreaker.triggerKind !== "unknown_external_effect")) {
    throw new KuloHttpError(409, "goal_circuit_broken", "因无进展或授权熔断受阻的 Goal 严禁通过备份恢复重确认直接清除熔断。");
  }
  const isCandidateFrozen = (g: Readonly<GoalRecord>) => {
    const fg = g as Readonly<FreezableGoalRecord>, pl = doc.plans[g.id];
    const hasCb = Object.values(continuityDoc.checkBacks).some((cb) => cb.goalId === g.id && ((cb as FreezableCheckBackRecord).backupFrozen || cb.pauseReason === BACKUP_RESTORE_PAUSE_REASON));
    return Boolean(fg.backupFrozen || hasCb || (pl && isPlanBackupFrozen(doc, pl, memDoc.unverifiedReplica, g)) || ((doc.backupFrozen || doc.unverifiedReplica || memDoc.unverifiedReplica) && g.status === "paused"));
  };
  if (!isCandidateFrozen(goal)) throw new KuloHttpError(409, "goal_not_backup_frozen", "该目标未处于旧备份恢复冻结状态，不可调用恢复重确认。");
  const minAfterEid = goal.frozenAfterEntryId ?? doc.frozenAfterEntryIdByConv?.[String(goal.conversationId)] ?? 0;
  if (input.confirmedByEntryId <= minAfterEid) throw scheduleAuthorityDenied("恢复重确认必须使用备份冻结之后产生的新前台用户确认消息。");
  const convGoals = Object.values(continuityDoc.goals).filter((g) => g.conversationId === goal.conversationId && g.status !== "completed" && g.status !== "cancelled");
  const frozenOrCyclePeers = convGoals.filter((g) => isCandidateFrozen(g) || Boolean(doc.reconfirmedGoalIds?.[g.id]));
  const allowBatchAll = isBatchReconfirmAllGoalsIntent(verifiedEntry.text);
  const matchedSelf = doesTextMatchGoalTarget(verifiedEntry.text, goal, frozenOrCyclePeers);
  const matchedOther = frozenOrCyclePeers.some((o) => o.id !== goal.id && doesTextMatchGoalTarget(verifiedEntry.text, o, frozenOrCyclePeers));
  if (!allowBatchAll && matchedOther && !matchedSelf) throw scheduleAuthorityDenied("用户确认消息指向其他冻结目标，拒绝串单恢复当前目标。");
  if (!allowBatchAll && frozenOrCyclePeers.length > 1 && !matchedSelf) throw scheduleAuthorityDenied("存在多个备份冻结目标时，用户消息必须明确指定目标 ID、唯一标题或声明“恢复全部冻结目标”。");
  const eidKey = String(input.confirmedByEntryId), priorConsume = doc.consumedGoalReconfirmEntries?.[eidKey];
  if (priorConsume && !priorConsume.goalIds.includes(goal.id) && !priorConsume.allowBatchAll && !matchedSelf) {
    throw scheduleAuthorityDenied("单条单目标恢复确认消息仅限一次性绑定消费，禁止复用同一条消息批量解冻多个独立 Goal。");
  }
  goal.generation = Math.max(goal.generation, continuityDoc.goalGenerationHighWater?.[goal.id] ?? 0) + 1;
  continuityDoc.goalGenerationHighWater![goal.id] = goal.generation;
  const grant = lookupGrantAlias(handoffDoc, `goal:${goal.id}`, "goal")?.grant, supervisors = grant?.supervisors ?? goal.supervisors;
  goal.authEpoch = computeWorkTargetAuthEpoch(stateDoc, asstDoc, {
    targetKey: grant?.targetKey ?? `goal:${goal.id}`, topicId: grant?.topicId ?? goal.topicId,
    projectId: grant?.projectId !== undefined ? grant.projectId : goal.projectId, ownerId: goal.owner, supervisors, generation: goal.generation,
  });
  const nextGrantRev = Math.max(handoffDoc.grantRevisionSeq ?? 0, grant?.revision ?? 0, goal.lastGrantRevision ?? 0, continuityDoc.goalGrantRevisionHighWater?.[goal.id] ?? 0) + 1;
  handoffDoc.grantRevisionSeq = nextGrantRev; goal.lastGrantRevision = nextGrantRev; goal.lastGrantUpdatedAt = Math.max(goal.lastGrantUpdatedAt ?? 0, now);
  continuityDoc.goalGrantRevisionHighWater![goal.id] = nextGrantRev;
  if (grant) Object.assign(grant, { generation: goal.generation, revision: nextGrantRev, authEpoch: goal.authEpoch, updatedAt: now });
  if (!(await isLiveGoalAuthValidInTx(tx, goal, { plan, isSourceLive: input.isSourceLive }))) throw scheduleAuthorityDenied("目标关联会话、工单代次或负责人授权已失效，无法恢复。");

  delete goal.backupFrozen; delete goal.frozenAfterEntryId; delete goal.frozenAtGeneration; delete goal.frozenReason; delete goal.frozenHighwaterEpoch;
  goal.reconfirmedByEntryId = input.confirmedByEntryId;
  doc.reconfirmedGoalIds ??= {}; doc.reconfirmedGoalIds[goal.id] = input.confirmedByEntryId;
  doc.consumedGoalReconfirmEntries ??= {};
  doc.consumedGoalReconfirmEntries[eidKey] = { goalIds: [...new Set([...(priorConsume?.goalIds ?? []), goal.id])], allowBatchAll: Boolean(priorConsume?.allowBatchAll || allowBatchAll) };
  const anyOtherFrozen = Object.values(doc.plans).some((p) => p.goalId !== goal.id && (p.backupFrozen || p.pauseReason === BACKUP_RESTORE_PAUSE_REASON))
    || Object.values(continuityDoc.checkBacks).some((cb) => cb.goalId !== goal.id && ((cb as FreezableCheckBackRecord).backupFrozen || cb.pauseReason === BACKUP_RESTORE_PAUSE_REASON))
    || Object.values(continuityDoc.goals).some((g) => g.id !== goal.id && Boolean((g as FreezableGoalRecord).backupFrozen));
  const patchWakeEpoch = (w: NonNullable<typeof handoffDoc.pendingWakes>[string]) => {
    w.authEpoch = goal.authEpoch; if (w.backstageEvent) w.backstageEvent.authEpoch = goal.authEpoch; if (w.wakeInstruction) w.wakeInstruction.authEpoch = goal.authEpoch;
  };
  handoffDoc.pendingWakes ??= {};
  for (const lw of Object.values(handoffDoc.pendingWakes)) if (lw && lw.status !== "dispatched" && (lw.targetKey === `goal:${goal.id}` || lw.targetKey === goal.id)) patchWakeEpoch(lw);
  if (doc.frozenPendingWakes) {
    for (const [wk, fw] of Object.entries(doc.frozenPendingWakes)) {
      const hitsGoal = fw.targetKey === `goal:${goal.id}` || fw.targetKey === goal.id;
      if (!hitsGoal && (fw.targetKey || anyOtherFrozen)) continue;
      const rest = clone(fw); rest.status = "pending"; delete rest.dispatchLeaseId; delete rest.dispatchClaimedAt;
      if (hitsGoal) patchWakeEpoch(rest);
      handoffDoc.pendingWakes[wk] = rest; delete doc.frozenPendingWakes[wk];
    }
    if (!Object.keys(doc.frozenPendingWakes).length) delete doc.frozenPendingWakes;
  }
  Object.assign(goal, { status: "active" as const, revision: goal.revision + 1, updatedAt: now });
  if (plan) {
    if (plan.circuitBreaker?.triggerKind === "unknown_external_effect") { delete plan.circuitBreaker; delete plan.circuitBreakerReason; }
    for (const w of plan.waves) if (w.status !== "completed") {
      for (const s of w.waveSteps) if (s.status === "paused") s.status = s.reworkCount > 0 ? "rework_pending" : "pending";
      w.status = "pending";
    }
    delete plan.backupFrozen; delete plan.pauseReason;
    Object.assign(plan, { status: "active" as const, reconfirmedByEntryId: input.confirmedByEntryId, updatedAt: now });
  }
  for (const cb of Object.values(continuityDoc.checkBacks)) {
    const fCb = cb as FreezableCheckBackRecord;
    if (cb.goalId === goal.id && cb.status === "paused" && (fCb.backupFrozen || cb.pauseReason === BACKUP_RESTORE_PAUSE_REASON)) {
      delete fCb.backupFrozen; delete fCb.frozenAfterEntryId; delete cb.pauseReason;
      Object.assign(cb, { status: "pending" as const, dueAt: input.resumeCheckBackDueAt ?? Math.max(cb.dueAt, now + 1_000), goalGeneration: goal.generation, goalAuthEpoch: goal.authEpoch, updatedAt: now });
      advanceCheckBackGenerationInDoc(continuityDoc, cb); cb.revision += 1;
    }
  }
  delete doc.unverifiedReplica;
  const anyStillFrozen = Object.values(doc.plans).some((p) => p.backupFrozen || p.pauseReason === BACKUP_RESTORE_PAUSE_REASON)
    || Object.values(continuityDoc.checkBacks).some((cb) => (cb as FreezableCheckBackRecord).backupFrozen || cb.pauseReason === BACKUP_RESTORE_PAUSE_REASON)
    || Object.values(continuityDoc.goals).some((g) => Boolean((g as FreezableGoalRecord).backupFrozen))
    || Object.keys(doc.frozenPendingWakes ?? {}).length > 0;
  if (!anyStillFrozen) { delete doc.backupFrozen; delete doc.backupFreezeReason; delete (continuityDoc as FreezableWorkContinuityState).backupRestoreFrozen; }
  continuityDoc.revision += 1; bumpEpochInMemory(doc);
  return compact({ goal: clone(goal), plan: plan ? clone(plan) : undefined });
}

export async function advanceHubGoalWaveStep(opts: {
  harness: Harness; stateDir: string; assistantLedger: AssistantLedger; uploads: KuloUploadStore;
  redact: (s: string) => string; isSourceLive?: (source: string) => boolean | Promise<boolean>;
  onScheduleChanged?: (ctx: Context) => Promise<void>;
  waveRunner?: (ctx: { goalId: string; waveId: string; stepId: string; source: string; attemptNumber: number; externalEffectKey?: string }) => Promise<StepRunnerOutput>;
  extVerifier?: (probe: { goalId: string; waveId: string; stepId: string; externalEffectKey: string; reservedGeneration: number; reservedAuthEpoch: string }) => Promise<ExternalEffectVerificationOutcome>;
  input: {
    conversationId: number; automaticTurn?: boolean; goalId: string; waveId: string; stepId: string;
    fallbackSource?: string; ticketId?: string; evidenceIds?: readonly string[]; assetIds?: readonly string[];
    externalEffectKey?: string; now: number;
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
      externalEffectKey: inp.externalEffectKey, isSourceLive: opts.isSourceLive, now: inp.now,
    });
  }, ctx);
  let stepSettled = false, runnerInvoked = false, settlingPromise: Promise<void> | undefined;
  const settleFailure = async (failedExec: ExecutedGoalWaveStep) => {
    if (stepSettled) return;
    if (settlingPromise) { await settlingPromise; return; }
    const normalizedExec: ExecutedGoalWaveStep = runnerInvoked
      ? failedExec
      : { ...failedExec, effectAttempted: false, effectVerified: undefined, pendingEffects: [] };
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
        return inspectLiveGoalAndSourceAuthInTx(tx, g, { plan: pl, step: stp, activeSource: src, isSourceLive: opts.isSourceLive });
      }, ctx),
      saveAsset: async (art) => ({ assetId: uploads.saveUpload({ name: art.filename, mimeType: art.mimeType, bytes: Buffer.from(art.content, "utf8"), ownerId: `conversation:${inp.conversationId}`, idempotencyKey: `wave:${art.goalId}:${art.waveId}:${art.stepId}:${reserved.reservation.attemptNumber}` }).id }),
      runStep: async (rc) => {
        runnerInvoked = true;
        const out: StepRunnerOutput = opts.waveRunner
          ? await opts.waveRunner({ goalId: reserved.goalId, waveId: reserved.waveId, stepId: reserved.stepId, ...rc })
          : await runProductionHubWaveStep({ harness, assistantLedger, uploads, goalId: reserved.goalId, waveId: reserved.waveId, stepId: reserved.stepId, conversationId: inp.conversationId, source: rc.source, isSourceLive: opts.isSourceLive, redact, ctx });
        if (rc.externalEffectKey) {
          const verifier = opts.extVerifier ?? ((p) => verifyExternalEffectInHub(harness, p, ctx));
          const eff = await verifier({ goalId: reserved.goalId, waveId: reserved.waveId, stepId: reserved.stepId, externalEffectKey: rc.externalEffectKey, reservedGeneration: reserved.reservation.reservedGeneration, reservedAuthEpoch: reserved.reservation.reservedAuthEpoch });
          return { ...out, effectVerified: eff.status === "applied", ...(eff.status === "unknown" ? { pendingEffects: [...(out.pendingEffects ?? []), `unverified_external_effect:${rc.externalEffectKey}`] } : {}) };
        }
        return { ...out, effectVerified: undefined };
      },
    });
    const candidateIds = [...(executed.assetId ? [executed.assetId] : []), ...(inp.evidenceIds ?? []), ...(inp.assetIds ?? []), ...executed.criteria.flatMap((c) => c.rawEvidenceIds ?? [])];
    const evVerifier = await buildHubWaveEvidenceVerifier({
      harness, assistantLedger, uploads, goalId: reserved.goalId, waveId: reserved.waveId, stepId: reserved.stepId,
      conversationId: inp.conversationId, activeSource: executed.usedSource, isSourceLive: opts.isSourceLive, candidateIds, redact, ctx,
    });
    const settled = await harness.commit((tx) => settleGoalWaveStepInTx(tx, {
      goalId: reserved.goalId, waveId: reserved.waveId, stepId: reserved.stepId, reservationId: reserved.reservation.reservationId,
      executed, isEvidenceReadable: evVerifier.isEvidenceReadable, readEvidenceText: evVerifier.readEvidenceText, isSourceLive: opts.isSourceLive, now: inp.now,
    }), ctx);
    stepSettled = true;
    await syncContinuityHighwaterAfterCommit(harness, stateDir, inp.now, ctx);
    if (settled.outcome === "circuit_broken" || settled.outcome === "reconcile_required" || settled.goalCompleted) await opts.onScheduleChanged?.(ctx);
    return { settled };
  } catch (err) {
    if (!stepSettled) {
      await settleFailure({
        reserved, usedSource: reserved.reservation.activeSource, triedSources: [reserved.reservation.activeSource],
        state: "failed", checkpointSummary: redact(err instanceof Error ? err.message : String(err)).slice(0, 300) || "步骤执行异常",
        effectAttempted: runnerInvoked,
        pendingEffects: runnerInvoked && reserved.reservation.externalEffectKey ? [`unverified_external_effect:${reserved.reservation.externalEffectKey}`] : [],
        delegationInjectionIgnored: false, criteria: [], logicalEvidenceKeys: [],
      });
    }
    throw err;
  }
}
