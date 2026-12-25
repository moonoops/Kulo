import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import type { Harness, Tx } from "@earendil-works/pi-durable";
import type * as P from "@kulo/protocol";
import type { VerificationReceipt } from "@kulo/protocol";
import type { AssistantLedger } from "./assistant-ledger.js";
import { KuloHttpError } from "./core/errors.js";
import { compact } from "./core/validation.js";
import {
  assertAuthorizedSource, assertWavePrerequisitesCompleted, BACKUP_RESTORE_PAUSE_REASON, buildHubWaveEvidenceVerifier,
  bumpEpochInMemory, computePersistedRecoveryCount, evaluateStepAcceptance, evaluateWaveBarrier,
  hasPendingGoalExternalEffectInDoc, inspectLiveGoalAndSourceAuthInTx, isLiveGoalAuthValidInTx,
  isPlanBackupFrozen, isTicketBoundToAnotherStepInPlan, isTicketCompatibleWithStepSource, locateWaveAndStep,
  markAttemptHistoryOutcome, MAX_STEP_AUTO_RETRIES, measureRealGoalProgress, mkStepAttachment,
  NO_PROGRESS_CIRCUIT_BREAKER_THRESHOLD, parseContinuityTicketRef, runProductionHubWaveStep,
  syncContinuityHighwaterAfterCommit, verifyExternalEffectInHub,
  type CircuitBreakerTriggerKind, type ExecutedGoalWaveStep, type ExternalEffectVerificationOutcome,
  type FreezableGoalRecord, type GoalWave, type GoalWavePlan, type GoalWaveStep, type GoalWaveStepStatus,
  type InFlightWaveStep, type ReservedGoalWaveStep, type StepRunnerOutput,
} from "./goal-convergence-helpers.js";
import { autoCleanNotSentReservationsInDoc, loadConvergenceDocsInTx, tripCircuitBreakerInTx } from "./goal-convergence-reconcile.js";
import { findMatchingForgottenTerm, PersonalityDoc } from "./personality.js";
import { forgottenForScope } from "./personality-doc.js";
import type { ProactiveDeliveryRecord } from "./proactive-delivery.js";
import { resolveScheduleCallerFromState, scheduleAuthorityDenied } from "./schedule-authority.js";
import { isActiveSettingsConversation, SettingsAssistantDoc } from "./settings-doc.js";
import { KuloStateDoc } from "./state.js";
import { BuiltinMemoryDoc } from "./summary-source-doc.js";
import type { KuloUploadStore } from "./uploads.js";
import { appendGoalCheckpointInDoc, assertGoalAuthorityCurrent, cleanContinuityRefs, cloneContinuity as clone, continuityUid, MAX_CHECKPOINT_SUMMARY_CHARS, redactContinuitySummary, reqContinuityText, validateGoalCheckpoint, type GoalRecord } from "./work-continuity-doc.js";
import { assertAuthorizationCapableSource, computeDeliverableRevision, detectUntrustedDelegationInjection, formatBoundEvidenceRef, isReservedBuiltinCriterionId, sanitizeUntrustedDeliverableText, type RequiredVerificationCriterionInput, type VerificationContentSourceKind } from "./work-verification.js";

export * from "./goal-convergence-helpers.js";
export * from "./goal-convergence-reconcile.js";

export interface CreateGoalWavePlanInput {
  goalId: string; authorizedSources: readonly string[]; sourceKind?: VerificationContentSourceKind;
  isSourceLive?: (source: string) => boolean | Promise<boolean>; stateDir?: string; now?: number;
  waves: ReadonlyArray<{ id?: string; title?: string; dependsOn?: readonly string[]; waveSteps: ReadonlyArray<{ id?: string; title: string; required?: boolean; primarySource: string; authorizedFallbackSources?: readonly string[]; ticketId?: string; ticketRunEpoch?: number; evidenceIds?: readonly string[]; assetIds?: readonly string[]; acceptanceText?: string; requiredCriteriaIds?: readonly string[]; externalEffectKey?: string }> }>;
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
  autoCleanNotSentReservationsInDoc(doc, now, goal.id);
  if (hasPendingGoalExternalEffectInDoc(doc, goal.id)) throw new KuloHttpError(409, "external_effect_reconcile_required", "该目标存在状态未明的外部写入，完成外部对账前严禁重建或覆盖波次计划。");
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
      if (extKey) {
        const led = doc.externalEffects[extKey];
        if (led && (led.status === "reconcile_required" || (led.status === "in_flight" && led.dispatchPhase !== "not_sent"))) throw new KuloHttpError(409, "external_effect_reconcile_required", `外部副作用键 '${extKey}' 处于待对账态，禁止挂载新计划重放。`);
        if (led?.status === "applied") throw new KuloHttpError(409, "external_effect_already_applied", `外部副作用键 '${extKey}' 已生效，禁止重复挂载执行。`);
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
        if (!(await isLiveGoalAuthValidInTx(tx, goal, { step: { id: sid, ticketId: normStepTid, ticketRunEpoch: stepRunEpoch }, activeSource: primarySource, isSourceLive: input.isSourceLive }))) {
          throw scheduleAuthorityDenied(`步骤 '${sid}' 关联工单 '${normStepTid}' 未获授权、作用域不匹配或代次已失效。`);
        }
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
  const goal = continuityDoc.goals[input.goalId], plan = doc.plans[input.goalId], now = input.now ?? Date.now();
  if (!goal || !plan) throw new KuloHttpError(404, "wave_plan_not_found", "目标或波次计划不存在。");
  if (isPlanBackupFrozen(doc, plan, memDoc.unverifiedReplica, goal)) throw new KuloHttpError(409, "backup_restore_frozen", BACKUP_RESTORE_PAUSE_REASON);
  autoCleanNotSentReservationsInDoc(doc, now, goal.id);
  const { wave, step } = locateWaveAndStep(plan, input.waveId, input.stepId);
  const extKey = input.externalEffectKey?.trim() || step.externalEffectKey;
  if (hasPendingGoalExternalEffectInDoc(doc, goal.id) || (extKey && (doc.externalEffects[extKey]?.status === "reconcile_required" || (doc.externalEffects[extKey]?.status === "in_flight" && doc.externalEffects[extKey]?.dispatchPhase !== "not_sent")))) {
    throw new KuloHttpError(409, "external_effect_reconcile_required", "存在未完成外部状态对账的步骤或副作用键，禁止盲目启动或重放。");
  }
  if (extKey && doc.externalEffects[extKey]?.status === "applied") throw new KuloHttpError(409, "external_effect_already_applied", `外部副作用 '${extKey}' 已核实生效，严禁重复执行。`);
  if (plan.circuitBreaker?.triggered || plan.status === "blocked" || goal.status === "blocked") throw new KuloHttpError(409, "circuit_breaker_open", plan.circuitBreakerReason ?? "目标已触发无进展或安全熔断，停止自动重试。");
  if (goal.status !== "active" || plan.status !== "active") throw new KuloHttpError(409, "goal_not_active", `目标状态为 ${goal.status}/${plan.status}，不可预留执行。`);
  assertGoalAuthorityCurrent(goal, { expectedGeneration: input.expectedGeneration, expectedAuthEpoch: input.expectedAuthEpoch, actorId: input.actorId ?? goal.owner });
  assertWavePrerequisitesCompleted(plan, wave);
  if (step.status !== "pending" && step.status !== "rework_pending") throw new KuloHttpError(409, "step_not_reservable", `步骤 ${step.id} 状态为 ${step.status}，不可重复预留。`);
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
    if (isTicketBoundToAnotherStepInPlan(plan, boundTid, step.id)) throw scheduleAuthorityDenied(`工单 '${boundTid}' 已绑定至计划内其他步骤，严禁跨步骤动态串单复用。`);
    const liveTk = stateDoc.tickets?.[boundTid];
    if (!liveTk || !isTicketCompatibleWithStepSource(liveTk, step.activeSource, goal, plan, step.id)) {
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
  if (!(await isLiveGoalAuthValidInTx(tx, goal, { plan, step, activeSource: step.activeSource, isSourceLive: input.isSourceLive }))) throw scheduleAuthorityDenied("目标关联的会话、工单代次或连接器授权已失效。");
  const persistedRecoveries = Math.max(step.recoveryCount, computePersistedRecoveryCount(step, goal.generation));
  if (step.reworkCount + persistedRecoveries > MAX_STEP_AUTO_RETRIES) throw new KuloHttpError(409, "retry_budget_exhausted", "单委派链自动返工与恢复共享预算已耗尽，禁止跨层连乘重试。");
  step.recoveryCount = persistedRecoveries;
  const attemptNumber = step.attemptCount + 1;
  const reservation: InFlightWaveStep = compact({
    reservationId: continuityUid("rsv"), reservedGeneration: goal.generation, reservedAuthEpoch: goal.authEpoch,
    reservedBreakerEpoch: plan.breakerEpoch ?? 0, reservedPlanRevision: plan.planRevision,
    activeSource: step.activeSource, attemptNumber, externalEffectKey: extKey, dispatchPhase: "not_sent" as const, reservedAt: now,
  });
  step.attemptHistory ??= [];
  step.attemptHistory.push({ attemptNumber, generation: goal.generation, reservationId: reservation.reservationId, activeSource: step.activeSource, dispatchPhase: "not_sent", reservedAt: now, outcome: "in_flight" });
  Object.assign(step, { attemptCount: attemptNumber, status: "in_flight" as const, inFlight: reservation });
  if (extKey) {
    const effTid = parseContinuityTicketRef(step.ticketId ?? goal.ticketId)?.ticketId;
    const effEpoch = step.ticketRunEpoch ?? (effTid === parseContinuityTicketRef(goal.ticketId)?.ticketId ? goal.ticketRunEpoch : undefined) ?? (effTid ? plan.pinnedTicketRunEpochs?.[effTid] : undefined);
    doc.externalEffects[extKey] = compact({
      externalEffectKey: extKey, goalId: goal.id, goalGeneration: goal.generation, goalAuthEpoch: goal.authEpoch,
      planRevision: plan.planRevision, waveId: wave.id, stepId: step.id, reservationId: reservation.reservationId,
      reservedGeneration: goal.generation, reservedAuthEpoch: goal.authEpoch, activeSource: step.activeSource, source: step.activeSource,
      ticketId: effTid, ticketRunEpoch: effEpoch, topicId: goal.topicId, conversationId: goal.conversationId,
      dispatchPhase: "not_sent" as const, status: "in_flight" as const, createdAt: doc.externalEffects[extKey]?.createdAt ?? now, updatedAt: now,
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

export async function markWaveStepDispatchStartedInTx(
  tx: Tx, input: { goalId: string; waveId: string; stepId: string; reservationId: string; activeSource?: string; now?: number },
): Promise<void> {
  const { doc } = await loadConvergenceDocsInTx(tx), now = input.now ?? Date.now();
  const plan = doc.plans[input.goalId];
  if (!plan) throw new KuloHttpError(404, "wave_plan_not_found", "目标波次计划不存在。");
  const { step } = locateWaveAndStep(plan, input.waveId, input.stepId);
  if (!step.inFlight || step.inFlight.reservationId !== input.reservationId) throw new KuloHttpError(409, "stale_step_reservation", "步骤预留凭据不存在或已失效。");
  step.inFlight.dispatchPhase = "dispatch_started";
  if (input.activeSource) step.inFlight.activeSource = input.activeSource;
  const hist = [...(step.attemptHistory ?? [])].reverse().find((h) => h.reservationId === input.reservationId);
  if (hist) hist.dispatchPhase = "dispatch_started";
  const extKey = step.inFlight.externalEffectKey;
  if (extKey && doc.externalEffects[extKey] && doc.externalEffects[extKey]!.reservationId === input.reservationId) {
    doc.externalEffects[extKey]!.dispatchPhase = "dispatch_started";
    doc.externalEffects[extKey]!.updatedAt = Math.max(doc.externalEffects[extKey]!.updatedAt, now);
  }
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
    throw err;
  }
}
export const executeGoalWaveParallel = (inputs: readonly ExecuteGoalWaveStepInput[]): Promise<ExecutedGoalWaveStep[]> =>
  Promise.all(inputs.map((item) => executeGoalWaveStep(item)));

export interface SettleGoalWaveStepInput {
  goalId: string; waveId: string; stepId: string; reservationId: string; executed: Omit<ExecutedGoalWaveStep, "reserved">; authExpired?: boolean;
  isEvidenceReadable?: (idOrRef: string) => boolean; readEvidenceText?: (assetId: string) => string | undefined;
  verifyLiveEvidenceInTx?: (tx: Tx) => Promise<{ isEvidenceReadable: (idOrRef: string) => boolean; readEvidenceText: (assetId: string) => string | undefined; evidenceTexts?: readonly string[] }>;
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
    if (st === "not_applied" || st === "applied") delete doc.externalEffects[extKey]!.dispatchPhase;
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
  const liveEv = input.verifyLiveEvidenceInTx ? await input.verifyLiveEvidenceInTx(tx) : undefined;
  const isEvidenceReadable = liveEv?.isEvidenceReadable ?? input.isEvidenceReadable;
  const readEvidenceText = liveEv?.readEvidenceText ?? input.readEvidenceText;
  const extPending = Boolean(extKey && input.executed.effectVerified !== true && input.executed.effectAttempted !== false);
  const pendingEffects = [...input.executed.pendingEffects, ...(extPending ? [`unverified_external_effect:${extKey}`] : [])];
  const receipt = evaluateStepAcceptance({
    goal, plan, waveId: wave.id, step, attemptNumber: inFlight.attemptNumber, usedSource,
    state: input.executed.state, summary: input.executed.checkpointSummary, deliverable: input.executed.deliverableText,
    assetId: input.executed.assetId, explicitCriteria: input.executed.criteria, pendingEffects,
    isEvidenceReadable, readEvidenceText, now,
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
  extVerifier?: (probe: { goalId: string; waveId: string; stepId: string; externalEffectKey: string; reservedGeneration: number; reservedAuthEpoch: string; reservationId?: string }) => Promise<ExternalEffectVerificationOutcome>;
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
        await harness.commit((tx) => markWaveStepDispatchStartedInTx(tx, {
          goalId: reserved.goalId, waveId: reserved.waveId, stepId: reserved.stepId,
          reservationId: reserved.reservation.reservationId, activeSource: rc.source, now: inp.now,
        }), ctx);
        await syncContinuityHighwaterAfterCommit(harness, stateDir, inp.now, ctx);
        runnerInvoked = true;
        const out: StepRunnerOutput = opts.waveRunner
          ? await opts.waveRunner({ goalId: reserved.goalId, waveId: reserved.waveId, stepId: reserved.stepId, ...rc })
          : await runProductionHubWaveStep({ harness, assistantLedger, uploads, goalId: reserved.goalId, waveId: reserved.waveId, stepId: reserved.stepId, conversationId: inp.conversationId, source: rc.source, isSourceLive: opts.isSourceLive, redact, ctx });
        if (rc.externalEffectKey) {
          const verifier = opts.extVerifier ?? ((p) => verifyExternalEffectInHub(harness, p, ctx));
          const eff = await verifier({ goalId: reserved.goalId, waveId: reserved.waveId, stepId: reserved.stepId, externalEffectKey: rc.externalEffectKey, reservedGeneration: reserved.reservation.reservedGeneration, reservedAuthEpoch: reserved.reservation.reservedAuthEpoch, reservationId: reserved.reservation.reservationId });
          return { ...out, effectVerified: eff.status === "applied", ...(eff.status === "unknown" ? { pendingEffects: [...(out.pendingEffects ?? []), `unverified_external_effect:${rc.externalEffectKey}`] } : {}) };
        }
        return { ...out, effectVerified: undefined };
      },
    });
    const candidateIds = [...(executed.assetId ? [executed.assetId] : []), ...(inp.evidenceIds ?? []), ...(inp.assetIds ?? []), ...executed.criteria.flatMap((c) => c.rawEvidenceIds ?? [])];
    const buildEv = (livePersonalDoc?: Awaited<ReturnType<Tx["doc"]>>) => buildHubWaveEvidenceVerifier({
      harness, assistantLedger, uploads, goalId: reserved.goalId, waveId: reserved.waveId, stepId: reserved.stepId,
      conversationId: inp.conversationId, activeSource: executed.usedSource, isSourceLive: opts.isSourceLive, candidateIds, redact,
      livePersonalDoc: livePersonalDoc as never, ctx,
    });
    const evVerifier = await buildEv();
    const settled = await harness.commit((tx) => settleGoalWaveStepInTx(tx, {
      goalId: reserved.goalId, waveId: reserved.waveId, stepId: reserved.stepId, reservationId: reserved.reservation.reservationId,
      executed, isEvidenceReadable: evVerifier.isEvidenceReadable, readEvidenceText: evVerifier.readEvidenceText,
      verifyLiveEvidenceInTx: async (liveTx) => buildEv(await liveTx.doc(PersonalityDoc)),
      isSourceLive: opts.isSourceLive, now: inp.now,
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
