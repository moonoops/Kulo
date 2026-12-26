import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import { UserEntry, type ConversationId, type EntryId, type Harness, type Tx } from "@earendil-works/pi-durable";
import type * as P from "@kulo/protocol";
import type { IdentitySaved, IdentityVersion } from "@kulo/protocol";
import type { AssistantLedger } from "./assistant-ledger.js";
import { AssistantDoc } from "./assistant-state.js";
import { KuloHttpError } from "./core/errors.js";
import { compact } from "./core/validation.js";
import {
  assertRelationshipProposalTargetMatches, BACKUP_RESTORE_PAUSE_REASON, BATCH_WAKE_CANCEL_RE, BATCH_WAKE_RECONFIRM_RE,
  buildHubWaveEvidenceVerifier, buildUnifiedMarkdownDiff, bumpEpochInMemory, computeCombinedContinuityDigest,
  computeCombinedContinuityDigestV1, computeCombinedContinuityEpoch, containsExactGoalId, CONTINUITY_DIGEST_VERSION,
  doesTextMatchGoalTarget, doesWakeRecordMatchNeedle, ensureGoalConvergenceState, evaluateStepAcceptance, evaluateWaveBarrier,
  explicitTokenMatchesGoalId, extractExplicitWorkTargetIds, GoalConvergenceDoc, goalWorkspaceVersion, hasExplicitGoalReconfirmIntent,
  hasExplicitRelationshipApprovalIntent, hasExplicitWakeCancelIntent, hasExplicitWakeReconfirmIntent, hasNegatedOrUndecidedActionClause,
  hasPendingGoalExternalEffectInDoc, inspectLiveGoalAndSourceAuthInTx, isBatchReconfirmAllGoalsIntent,
  isLedgerOwnedByStep, isLiveGoalAuthValidInTx, isPlanBackupFrozen, isWakeAllowedInCallerScope, locateWaveAndStep,
  markAttemptHistoryOutcome, mkStepAttachment, parseContinuityTicketRef, PSYCH_EVAL_RE,
  readContinuityHighwater, resolveCallerWakeTopicScope, runWithLedgerVerificationBarrier, sha256Hex, SINGLE_ONLY_MODIFIER_RE,
  syncContinuityHighwaterAfterCommit, verifyForegroundUserEntryInTx, wakeNeedleMatchesId,
  type CircuitBreakerTriggerKind, type ExternalEffectVerificationOutcome, type FreezableCheckBackRecord,
  type FreezableGoalRecord, type FreezableWorkContinuityState, type GoalConvergenceDurableState,
  type GoalWave, type GoalWavePlan, type GoalWavePlanStatus, type GoalWaveStep, type GoalWaveStepStatus,
  type PendingDispatchHighwaterEntry, type RelationshipEvolutionProposal, type RelationshipFactInput,
} from "./goal-convergence-helpers.js";
import { isUneditedIdentityPlaceholder, type KuloIdentityFiles } from "./identity-files.js";
import { isSafeMemoryText } from "./memory-helpers.js";
import { checkRelationshipAntiWipe, findMatchingForgottenTerm, PersonalityDoc, stripAllForgottenTermsFromMarkdown } from "./personality.js";
import { forgottenForScope } from "./personality-doc.js";
import { admitProactiveDeliveryInTx, allocateProactiveGenerationInTx, type ProactiveDeliveryRecord } from "./proactive-delivery.js";
import { computeWorkTargetAuthEpoch, extractUserEntryPlainText, isAutomaticScheduleTurnEntry, resolveScheduleCallerFromState, scheduleAuthorityDenied } from "./schedule-authority.js";
import { isActiveSettingsConversation, SettingsAssistantDoc } from "./settings-doc.js";
import { KuloStateDoc } from "./state.js";
import { BuiltinMemoryDoc } from "./summary-source-doc.js";
import { KuloUserEntry } from "./ui-cards.js";
import type { KuloUploadStore } from "./uploads.js";
import { advanceCheckBackGenerationInDoc, appendGoalCheckpointInDoc, cloneContinuity as clone, continuityUid, ensureWorkContinuityState, MAX_CHECKPOINT_SUMMARY_CHARS, redactContinuitySummary, reqContinuityText, WorkContinuityDoc, type GoalRecord, type WorkContinuityDurableState } from "./work-continuity-doc.js";
import { ensureWorkHandoffState, lookupGrantAlias, WorkHandoffDoc, type PendingOwnerWakeRecord } from "./work-handoff.js";
import { computeDeliverableRevision, formatBoundEvidenceRef } from "./work-verification.js";

export async function loadConvergenceDocsInTx(tx: Tx) {
  const [doc, continuityDoc] = await Promise.all([tx.doc(GoalConvergenceDoc), tx.doc(WorkContinuityDoc)]);
  ensureGoalConvergenceState(doc); ensureWorkContinuityState(continuityDoc);
  return { doc, continuityDoc };
}

export function pauseOpenCheckBacksInDoc(continuityDoc: WorkContinuityDurableState, reason: string, now: number, goalId?: string, markBackupFrozen = false): string[] {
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

export async function tripCircuitBreakerInTx(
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

export function autoCleanNotSentReservationsInDoc(
  doc: GoalConvergenceDurableState, now: number, goalId?: string,
): Array<{ goalId: string; waveId: string; stepId: string; externalEffectKey: string; outcome: "not_applied" }> {
  const cleanedEffects: Array<{ goalId: string; waveId: string; stepId: string; externalEffectKey: string; outcome: "not_applied" }> = [];
  for (const plan of Object.values(doc.plans)) {
    if (goalId && plan.goalId !== goalId) continue;
    for (const w of plan.waves) for (const s of w.waveSteps) {
      if (s.status !== "in_flight" || s.inFlight?.dispatchPhase !== "not_sent") continue;
      const extKey = s.inFlight.externalEffectKey, resId = s.inFlight.reservationId;
      markAttemptHistoryOutcome(s, resId, "not_sent_reset", now);
      delete s.inFlight;
      if (plan.activeReservations?.[`${w.id}:${s.id}`]?.reservationId === resId) {
        delete plan.activeReservations[`${w.id}:${s.id}`];
        if (!Object.keys(plan.activeReservations).length) delete plan.activeReservations;
      }
      s.status = "rework_pending";
      const led = extKey ? doc.externalEffects[extKey] : undefined;
      if (extKey && isLedgerOwnedByStep(led, { goalId: plan.goalId, waveId: w.id, stepId: s.id, reservationId: resId }) && led.status !== "applied") {
        Object.assign(led, { status: "not_applied" as const, updatedAt: now });
        delete led.dispatchPhase;
        cleanedEffects.push({ goalId: plan.goalId, waveId: w.id, stepId: s.id, externalEffectKey: extKey, outcome: "not_applied" });
      }
      plan.updatedAt = Math.max(plan.updatedAt, now);
    }
  }
  for (const eff of Object.values(doc.externalEffects)) {
    if ((goalId && eff.goalId !== goalId) || eff.status !== "in_flight" || eff.dispatchPhase !== "not_sent") continue;
    eff.status = "not_applied"; delete eff.dispatchPhase; eff.updatedAt = now;
    if (!cleanedEffects.some((c) => c.externalEffectKey === eff.externalEffectKey)) {
      cleanedEffects.push({ goalId: eff.goalId, waveId: eff.waveId, stepId: eff.stepId, externalEffectKey: eff.externalEffectKey, outcome: "not_applied" });
    }
  }
  return cleanedEffects;
}

type FreezableWake = PendingOwnerWakeRecord & { backupFrozen?: boolean };
function setWakeBackupFrozenFlag(w: FreezableWake, frozen: boolean): void {
  if (frozen) {
    w.backupFrozen = true;
    if (w.backstageEvent) (w.backstageEvent as { backupFrozen?: boolean }).backupFrozen = true;
    if (w.wakeInstruction) (w.wakeInstruction as { backupFrozen?: boolean }).backupFrozen = true;
  } else {
    delete w.backupFrozen;
    if (w.backstageEvent) delete (w.backstageEvent as { backupFrozen?: boolean }).backupFrozen;
    if (w.wakeInstruction) delete (w.wakeInstruction as { backupFrozen?: boolean }).backupFrozen;
  }
}

function clearGlobalBackupFreezeIfNoGoalsFrozen(doc: GoalConvergenceDurableState, continuityDoc: WorkContinuityDurableState): boolean {
  const isGoalDone = (gid: string) => {
    const g = continuityDoc.goals[gid], pl = doc.plans[gid];
    return !g || g.status === "completed" || g.status === "cancelled" || (g.status === "blocked" && Boolean(pl?.circuitBreaker?.triggered && pl.circuitBreaker.triggerKind !== "unknown_external_effect"));
  };
  for (const p of Object.values(doc.plans)) if (p.status === "completed" || p.status === "cancelled" || isGoalDone(p.goalId)) { delete p.backupFrozen; if (p.pauseReason === BACKUP_RESTORE_PAUSE_REASON) delete p.pauseReason; }
  for (const cb of Object.values(continuityDoc.checkBacks)) if (cb.status === "completed" || cb.status === "cancelled" || isGoalDone(cb.goalId)) { delete (cb as FreezableCheckBackRecord).backupFrozen; if (cb.pauseReason === BACKUP_RESTORE_PAUSE_REASON) delete cb.pauseReason; }
  for (const g of Object.values(continuityDoc.goals)) if (isGoalDone(g.id)) delete (g as FreezableGoalRecord).backupFrozen;
  const anyGoalOrPlanFrozen = Object.values(doc.plans).some((p) => Boolean(p.backupFrozen || p.pauseReason === BACKUP_RESTORE_PAUSE_REASON))
    || Object.values(continuityDoc.checkBacks).some((cb) => cb.status === "paused" && Boolean((cb as FreezableCheckBackRecord).backupFrozen || cb.pauseReason === BACKUP_RESTORE_PAUSE_REASON))
    || Object.values(continuityDoc.goals).some((g) => Boolean((g as FreezableGoalRecord).backupFrozen));
  if (!anyGoalOrPlanFrozen) {
    doc.backupFrozen = false; delete doc.backupFreezeReason; delete doc.unverifiedReplica;
    (continuityDoc as FreezableWorkContinuityState).backupRestoreFrozen = false;
  }
  return anyGoalOrPlanFrozen;
}

export async function freezeOnBackupRestoreInTx(
  tx: Tx, input: { highwaterMaxEpoch?: number; markGlobalFrozen?: boolean; replicaToken?: string; pendingDispatchReservations?: Readonly<Record<string, PendingDispatchHighwaterEntry>>; stateDir?: string; now?: number } = {},
): Promise<{ frozenGoalIds: string[]; frozenPlanIds: string[]; frozenCheckBackIds: string[] }> {
  const [{ doc, continuityDoc }, handoffDoc, stateDoc, memDoc] = await Promise.all([
    loadConvergenceDocsInTx(tx), tx.doc(WorkHandoffDoc), tx.doc(KuloStateDoc), tx.doc(BuiltinMemoryDoc),
  ]);
  ensureWorkHandoffState(handoffDoc);
  const now = input.now ?? Date.now(), frozenGoalIds: string[] = [], frozenPlanIds: string[] = [], pendingDisp = input.pendingDispatchReservations;
  delete doc.reconfirmedGoalIds; delete doc.consumedGoalReconfirmEntries; delete doc.consumedConfirmEntryIds;
  const effReplica = input.replicaToken ?? (memDoc.unverifiedReplica ? String(memDoc.unverifiedReplica) : undefined);
  if (effReplica) doc.lastFrozenReplicaToken = effReplica;
  for (const plan of Object.values(doc.plans)) {
    if (plan.status === "completed" || plan.status === "cancelled") continue;
    const preserveBreaker = Boolean(plan.circuitBreaker?.triggered && plan.circuitBreaker.triggerKind !== "unknown_external_effect");
    let hasUnknownEffect = false;
    for (const w of plan.waves) if (w.status !== "completed") {
      for (const s of w.waveSteps) if (s.status !== "accepted" && s.status !== "failed") {
        const extKey = s.inFlight?.externalEffectKey ?? (s.status === "reconcile_required" ? s.externalEffectKey : undefined);
        const ownedLed = extKey && isLedgerOwnedByStep(doc.externalEffects[extKey], { goalId: plan.goalId, waveId: w.id, stepId: s.id, reservationId: s.inFlight?.reservationId }) ? doc.externalEffects[extKey] : undefined;
        const resId = s.inFlight?.reservationId ?? ownedLed?.reservationId;
        const crossedBarrier = Boolean((resId && pendingDisp?.[resId]) || (s.externalEffectKey && extKey && s.externalEffectKey !== extKey));
        const notSent = !crossedBarrier && s.inFlight?.dispatchPhase === "not_sent" && (!ownedLed || ownedLed.dispatchPhase === "not_sent");
        if (!notSent && (crossedBarrier || s.status === "reconcile_required" || (extKey && !s.inFlight?.effectVerified))) {
          s.status = "reconcile_required"; hasUnknownEffect = true;
          if (ownedLed?.status === "in_flight") { ownedLed.status = "reconcile_required"; ownedLed.updatedAt = now; }
        } else if (!preserveBreaker) {
          if (notSent && ownedLed?.status === "in_flight") { ownedLed.status = "not_applied"; delete ownedLed.dispatchPhase; ownedLed.updatedAt = now; }
          markAttemptHistoryOutcome(s, s.inFlight?.reservationId, "backup_frozen_reset", now);
          delete s.inFlight; delete plan.activeReservations?.[`${w.id}:${s.id}`]; s.status = "paused";
        }
      }
      if (!preserveBreaker) w.status = hasUnknownEffect ? "blocked" : "paused";
    }
    if (plan.activeReservations && !Object.keys(plan.activeReservations).length) delete plan.activeReservations;
    delete plan.reconfirmedByEntryId;
    if (!preserveBreaker) {
      plan.backupFrozen = true;
      Object.assign(plan, { status: (hasUnknownEffect ? "blocked" : "paused") as GoalWavePlanStatus, pauseReason: BACKUP_RESTORE_PAUSE_REASON, updatedAt: now });
      frozenPlanIds.push(plan.goalId);
    } else plan.updatedAt = now;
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
    if (w && w.status !== "dispatched") {
      w.status = "pending"; delete w.dispatchLeaseId; delete w.dispatchClaimedAt;
      setWakeBackupFrozenFlag(w as FreezableWake, true);
      doc.frozenPendingWakes ??= {}; doc.frozenPendingWakes[wk] = clone(w as FreezableWake);
      const wTid = w.topicId ?? (w.targetKind === "topic" && w.targetKey ? w.targetKey.replace(/^topic:/, "") : "root");
      const wCid = Number(stateDoc.topics?.[wTid]?.conversationId ?? stateDoc.topics?.root?.conversationId ?? 0);
      if (wCid > 0) doc.frozenAfterEntryIdByConv[String(wCid)] = await getLatestEid(wCid);
      frozenWakeCount++;
    }
  }
  if (frozenWakeCount > 0) handoffDoc.grantRevisionSeq = (handoffDoc.grantRevisionSeq ?? 0) + 1;
  const anyGoalFrozen = clearGlobalBackupFreezeIfNoGoalsFrozen(doc, continuityDoc);
  if (anyGoalFrozen) {
    doc.backupFrozen = true; doc.backupFreezeReason = BACKUP_RESTORE_PAUSE_REASON;
    (continuityDoc as FreezableWorkContinuityState).backupRestoreFrozen = true;
  }
  if (frozenGoalIds.length || frozenCheckBackIds.length || anyGoalFrozen) continuityDoc.revision += 1;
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
  verifyExternalEffect?: (probe: { goalId: string; waveId: string; stepId: string; externalEffectKey: string; reservedGeneration: number; reservedAuthEpoch: string; reservationId?: string; expectedEffectKind?: string; expectedCanonicalTarget?: string; expectedOperationDigest?: string }) => Promise<ExternalEffectVerificationOutcome>;
}
export interface ReconcileGoalConvergenceResult {
  mode: "normal_restart" | "backup_restore_frozen"; frozenGoalIds: string[]; frozenCheckBackIds: string[];
  reconciledEffects: Array<{ goalId: string; waveId: string; stepId: string; externalEffectKey: string; outcome: "applied" | "not_applied" | "unknown_blocked" }>;
}

export async function reconcileGoalConvergenceOnStartup(
  harness: Harness, options: ReconcileGoalConvergenceOptions, ctx: Context = BG,
): Promise<ReconcileGoalConvergenceResult> {
  const now = options.now ?? Date.now(), highwater = readContinuityHighwater(options.stateDir);
  type Probe = { goalId: string; waveId: string; stepId: string; externalEffectKey: string; reservedGeneration: number; reservedAuthEpoch: string; reservationId?: string; expectedEffectKind?: string; expectedCanonicalTarget?: string; expectedOperationDigest?: string };
  const stage1 = await harness.commit(async (tx) => {
    const [{ doc, continuityDoc }, handoffDoc, memDoc] = await Promise.all([loadConvergenceDocsInTx(tx), tx.doc(WorkHandoffDoc), tx.doc(BuiltinMemoryDoc)]);
    ensureWorkHandoffState(handoffDoc);
    if (options.unverifiedReplica) doc.unverifiedReplica = true;
    const liveEpoch = computeCombinedContinuityEpoch(doc, continuityDoc, handoffDoc), liveDigest = computeCombinedContinuityDigest(doc, continuityDoc, handoffDoc);
    const sameEpochDigestMatch = liveDigest === highwater.lastStateDigest
      || ((highwater.digestVersion ?? 1) < CONTINUITY_DIGEST_VERSION && computeCombinedContinuityDigestV1(doc, continuityDoc, handoffDoc) === highwater.lastStateDigest);
    const hasPendingDispatchRollback = Object.entries(highwater.pendingDispatchReservations ?? {}).some(([rid, meta]) => {
      const stp = doc.plans[meta.goalId]?.waves.find((w) => w.id === meta.waveId)?.waveSteps.find((s) => s.id === meta.stepId);
      const led = meta.externalEffectKey ? doc.externalEffects[meta.externalEffectKey] : undefined;
      return Boolean((stp?.status === "in_flight" && stp.inFlight?.reservationId === rid && stp.inFlight.dispatchPhase === "not_sent")
        || (led?.status === "in_flight" && led.reservationId === rid && led.dispatchPhase === "not_sent"));
    });
    const rolledBack = highwater.corrupted || liveEpoch < highwater.maxEpoch || hasPendingDispatchRollback
      || (highwater.maxEpoch > 0 && Boolean(highwater.lastStateDigest) && liveEpoch === highwater.maxEpoch && !sameEpochDigestMatch);
    const memRepTok = memDoc.unverifiedReplica ? String(memDoc.unverifiedReplica) : undefined;
    const unhandledReplica = Boolean(options.unverifiedReplica || doc.unverifiedReplica || (memRepTok && !doc.backupFrozen && doc.lastFrozenReplicaToken !== memRepTok));
    if (rolledBack || unhandledReplica) {
      for (const eff of Object.values(doc.externalEffects)) {
        if (eff.status === "in_flight" && (eff.dispatchPhase !== "not_sent" || Boolean(highwater.pendingDispatchReservations?.[eff.reservationId]))) {
          eff.status = "reconcile_required"; eff.updatedAt = now;
        }
      }
      const frozen = await freezeOnBackupRestoreInTx(tx, { highwaterMaxEpoch: highwater.corrupted ? liveEpoch : highwater.maxEpoch, replicaToken: memRepTok, pendingDispatchReservations: highwater.pendingDispatchReservations, now });
      return { mode: "backup_restore_frozen" as const, ...frozen, probes: [] as Probe[], autoCleaned: [] as ReconcileGoalConvergenceResult["reconciledEffects"] };
    }
    const autoCleaned = autoCleanNotSentReservationsInDoc(doc, now);
    const probes: Probe[] = [], seenProbeKeys = new Set<string>(autoCleaned.map((c) => `${c.goalId}:${c.externalEffectKey}`));
    let dirty = autoCleaned.length > 0;
    for (const plan of Object.values(doc.plans)) if (plan.status === "active" || plan.status === "blocked" || plan.status === "paused") {
      for (const w of plan.waves) for (const s of w.waveSteps) {
        const extKey = s.inFlight?.externalEffectKey ?? (s.status === "reconcile_required" ? s.externalEffectKey : undefined);
        if ((s.status === "in_flight" || s.status === "reconcile_required") && extKey && !s.inFlight?.effectVerified) {
          s.status = "reconcile_required"; dirty = true;
          const rawLed = doc.externalEffects[extKey];
          const ownedLed = isLedgerOwnedByStep(rawLed, { goalId: plan.goalId, waveId: w.id, stepId: s.id, reservationId: s.inFlight?.reservationId }) ? rawLed : undefined;
          if (ownedLed && ownedLed.status !== "applied") { ownedLed.status = "reconcile_required"; ownedLed.updatedAt = now; }
          seenProbeKeys.add(`${plan.goalId}:${extKey}`);
          probes.push(compact({
            goalId: plan.goalId, waveId: w.id, stepId: s.id, externalEffectKey: extKey,
            reservedGeneration: s.inFlight?.reservedGeneration ?? ownedLed?.reservedGeneration ?? 1,
            reservedAuthEpoch: s.inFlight?.reservedAuthEpoch ?? ownedLed?.reservedAuthEpoch ?? "",
            reservationId: s.inFlight?.reservationId ?? ownedLed?.reservationId,
            expectedEffectKind: s.inFlight?.expectedEffectKind ?? ownedLed?.expectedEffectKind ?? s.expectedEffectKind,
            expectedCanonicalTarget: s.inFlight?.expectedCanonicalTarget ?? ownedLed?.expectedCanonicalTarget ?? s.expectedCanonicalTarget,
            expectedOperationDigest: s.inFlight?.expectedOperationDigest ?? ownedLed?.expectedOperationDigest ?? s.expectedOperationDigest,
          }));
        } else if (s.status === "in_flight" && !extKey) {
          markAttemptHistoryOutcome(s, s.inFlight?.reservationId, "interrupted_reset", now);
          delete s.inFlight; delete plan.activeReservations?.[`${w.id}:${s.id}`];
          if (plan.activeReservations && !Object.keys(plan.activeReservations).length) delete plan.activeReservations;
          s.status = s.reworkCount > 0 ? "rework_pending" : "pending"; dirty = true;
        }
      }
    }
    for (const eff of Object.values(doc.externalEffects)) {
      if ((eff.status === "in_flight" || eff.status === "reconcile_required") && !seenProbeKeys.has(`${eff.goalId}:${eff.externalEffectKey}`)) {
        eff.status = "reconcile_required"; eff.updatedAt = now; dirty = true;
        probes.push(compact({
          goalId: eff.goalId, waveId: eff.waveId, stepId: eff.stepId, externalEffectKey: eff.externalEffectKey,
          reservedGeneration: eff.reservedGeneration, reservedAuthEpoch: eff.reservedAuthEpoch, reservationId: eff.reservationId,
          expectedEffectKind: eff.expectedEffectKind, expectedCanonicalTarget: eff.expectedCanonicalTarget, expectedOperationDigest: eff.expectedOperationDigest,
        }));
      }
    }
    if (dirty) bumpEpochInMemory(doc);
    return { mode: "normal_restart" as const, frozenGoalIds: [] as string[], frozenCheckBackIds: [] as string[], probes, autoCleaned };
  }, ctx);
  await syncContinuityHighwaterAfterCommit(harness, options.stateDir, now, ctx);
  if (stage1.mode === "backup_restore_frozen" || !stage1.probes.length) return { mode: stage1.mode, frozenGoalIds: stage1.frozenGoalIds, frozenCheckBackIds: stage1.frozenCheckBackIds, reconciledEffects: stage1.autoCleaned };
  const reconciledEffects: ReconcileGoalConvergenceResult["reconciledEffects"] = [...stage1.autoCleaned];
  for (const p of stage1.probes) {
    let verified: ExternalEffectVerificationOutcome = { status: "unknown", reason: "未提供外部状态核验钩子" };
    if (options.verifyExternalEffect) {
      try { verified = await options.verifyExternalEffect(p); }
      catch (err) { verified = { status: "unknown", reason: err instanceof Error ? err.message : String(err) }; }
    }
    const outcome = await runWithLedgerVerificationBarrier(options.assistantLedger, () => harness.commit(async (tx) => {
      const [{ doc, continuityDoc }, stateDoc, asstDoc, handoffDoc, memDoc, personalDoc] = await Promise.all([
        loadConvergenceDocsInTx(tx), tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(WorkHandoffDoc), tx.doc(BuiltinMemoryDoc), tx.doc(PersonalityDoc),
      ]);
      const goal = continuityDoc.goals[p.goalId], plan = doc.plans[p.goalId];
      const rawLed = doc.externalEffects[p.externalEffectKey];
      const led = isLedgerOwnedByStep(rawLed, { goalId: p.goalId, waveId: p.waveId, stepId: p.stepId, reservationId: p.reservationId }) ? rawLed : undefined;
      let wave: GoalWave | undefined, step: GoalWaveStep | undefined;
      if (plan) { try { ({ wave, step } = locateWaveAndStep(plan, p.waveId, p.stepId)); } catch { /* step absent */ } }
      const frozenK = step?.externalEffectKey?.trim() || undefined;
      const inFlightK = step?.inFlight?.externalEffectKey?.trim() || undefined;
      const actResK = plan?.activeReservations?.[`${p.waveId}:${p.stepId}`]?.externalEffectKey?.trim() || undefined;
      const keySet = new Set([p.externalEffectKey, frozenK, inFlightK, actResK, led?.externalEffectKey?.trim()].filter((x): x is string => Boolean(x)));
      const effVerified: ExternalEffectVerificationOutcome = keySet.size > 1
        ? { status: "unknown", reason: `计划步骤冻结效果键 '${frozenK ?? ""}' 与在途或回执效果键 '${p.externalEffectKey}' 不一致` }
        : verified;
      const outKind = effVerified.status === "applied" ? ("applied" as const) : effVerified.status === "not_applied" ? ("not_applied" as const) : ("unknown_blocked" as const);
      if (!goal || !plan) {
        if (led && led.status !== "applied") { led.status = effVerified.status === "applied" ? "applied" : effVerified.status === "not_applied" ? "not_applied" : "reconcile_required"; led.updatedAt = now; bumpEpochInMemory(doc); }
        return outKind;
      }
      const clearStepRes = () => {
        if (step && (!p.reservationId || !step.inFlight || step.inFlight.reservationId === p.reservationId)) delete step.inFlight;
        const stepKey = `${p.waveId}:${p.stepId}`;
        if (plan.activeReservations && (!p.reservationId || plan.activeReservations[stepKey]?.reservationId === p.reservationId)) {
          delete plan.activeReservations[stepKey];
          if (!Object.keys(plan.activeReservations).length) delete plan.activeReservations;
        }
      };
      if (goal.status === "cancelled" || goal.status === "completed") {
        if (led && (led.status !== "applied" || effVerified.status === "applied")) {
          Object.assign(led, {
            status: effVerified.status === "applied" ? ("applied" as const) : effVerified.status === "not_applied" ? ("not_applied" as const) : ("reconcile_required" as const),
            ...(effVerified.status === "applied" ? { verifiedSummary: redactContinuitySummary(effVerified.summary ?? `已结束/已取消目标审计记录外部动作 ${p.externalEffectKey} 已生效`, 300), verifiedAssetId: effVerified.assetId } : {}),
            ...(effVerified.status === "unknown" && effVerified.reason ? { lastReason: effVerified.reason } : {}), updatedAt: now,
          });
        }
        if (step) {
          markAttemptHistoryOutcome(step, step.inFlight?.reservationId, "stale_generation", now);
          clearStepRes();
          if (goal.status === "cancelled" && step.status !== "accepted" && step.status !== "failed") step.status = "paused";
        }
        if (goal.status === "cancelled" && plan.status !== "cancelled") { plan.status = "cancelled"; plan.updatedAt = now; }
        bumpEpochInMemory(doc); return outKind;
      }
      const stillBackupFrozen = Boolean(plan.backupFrozen || (goal as FreezableGoalRecord).backupFrozen || isPlanBackupFrozen(doc, plan, memDoc.unverifiedReplica, goal));
      if (effVerified.status === "not_applied") {
        if (led && led.status !== "applied") { led.status = "not_applied"; delete led.dispatchPhase; led.updatedAt = now; }
        if (step && wave) {
          markAttemptHistoryOutcome(step, step.inFlight?.reservationId, "interrupted_reset", now);
          clearStepRes(); step.status = stillBackupFrozen ? "paused" : (step.reworkCount > 0 ? "rework_pending" : "pending");
          if (!plan.circuitBreaker || plan.circuitBreaker.triggerKind === "unknown_external_effect") {
            delete plan.circuitBreaker; delete plan.circuitBreakerReason;
            plan.status = stillBackupFrozen ? "paused" : "active";
            if (goal.status === "blocked") goal.status = stillBackupFrozen ? "paused" : "active";
          }
          if (wave.status === "blocked" && !plan.circuitBreaker) wave.status = stillBackupFrozen ? "paused" : "running";
        }
        bumpEpochInMemory(doc); return "not_applied" as const;
      }
      if (effVerified.status === "applied") {
        const sum = redactContinuitySummary(effVerified.summary ?? `崩溃对账确认外部写入 ${p.externalEffectKey} 已生效`, 300);
        if (led) { Object.assign(led, { status: "applied" as const, verifiedSummary: sum, verifiedAssetId: effVerified.assetId, updatedAt: now }); delete led.dispatchPhase; }
        if (!step || !wave) { bumpEpochInMemory(doc); return "applied" as const; }
        const srcLive = options.isSourceLive ? Boolean(await options.isSourceLive(step.activeSource)) : true;
        const liveAuth = await inspectLiveGoalAndSourceAuthInTx(tx, goal, { plan, waveId: wave.id, step, activeSource: step.activeSource, isSourceLive: options.isSourceLive });
        const { version, stale } = await goalWorkspaceVersion(tx, goal, step);
        const staleOrRevoked = stale || goal.generation !== p.reservedGeneration || Boolean(p.reservedAuthEpoch && goal.authEpoch !== p.reservedAuthEpoch)
          || Boolean(led?.planRevision !== undefined && plan.planRevision !== led.planRevision) || !liveAuth.goalValid || !liveAuth.sourceValid || !srcLive;
        const boundTid = parseContinuityTicketRef(step.ticketId)?.ticketId, boundTk = boundTid ? stateDoc.tickets?.[boundTid] : undefined;
        const boundTkNotReady = Boolean(boundTid && (!boundTk || boundTk.status !== "ready" || boundTk.latestReport?.state !== "ready"));
        clearStepRes();
        if (staleOrRevoked || boundTkNotReady) {
          markAttemptHistoryOutcome(step, undefined, "circuit_broken", now);
          const why = !srcLive || !liveAuth.sourceValid ? `信息源 '${step.activeSource}' 离线或授权已失效` : boundTkNotReady ? `关联工单 '${boundTid}' 未处于就绪终态` : "启动对账期间目标或关联工单代次授权已失效";
          step.lastError = `外部动作 ${p.externalEffectKey} 已生效，但${why}，需人工确认`;
          await tripCircuitBreakerInTx(tx, goal, plan, wave, step, { kind: "auth_expired", missing: step.lastError, stepStatus: "blocked", now });
          bumpEpochInMemory(doc); return "applied" as const;
        }
        const liveVerifier = !options.isEvidenceReadable && (options.assistantLedger || options.uploads)
          ? await buildHubWaveEvidenceVerifier({
              harness, assistantLedger: options.assistantLedger, uploads: options.uploads, goalId: p.goalId, waveId: p.waveId, stepId: p.stepId,
              conversationId: goal.conversationId, activeSource: step.activeSource, isSourceLive: options.isSourceLive,
              candidateIds: [...(effVerified.assetId ? [effVerified.assetId] : []), ...(effVerified.criteria ?? []).flatMap((c) => c.evidenceIds ?? []), ...(step.evidenceIds ?? []), ...(step.assetIds ?? []), ...(boundTid ? [`ticket:${boundTid}`, boundTid] : [])],
              redact: options.redact ?? ((s) => s), liveDocs: { st: stateDoc, asst: asstDoc, cont: continuityDoc, conv: doc, handoff: handoffDoc, personal: personalDoc }, ctx,
            })
          : undefined;
        const isEvRead = options.isEvidenceReadable ?? liveVerifier?.isEvidenceReadable;
        const readEvTxt = options.readEvidenceText ?? liveVerifier?.readEvidenceText;
        const priorHardBreaker = Boolean(plan.circuitBreaker?.triggered && plan.circuitBreaker.triggerKind !== "unknown_external_effect");
        const tid = `${goal.id}:${wave.id}:${step.id}`, ep = Math.max(1, step.attemptCount);
        const rep: P.WorkerReportRecord = compact({ state: "ready" as const, summary: sum, deliverable: effVerified.deliverable, attachments: effVerified.assetId ? [mkStepAttachment(effVerified.assetId, step.id)] : undefined, at: now });
        const dRev = computeDeliverableRevision({ id: tid, runEpoch: ep, latestReport: rep }, rep);
        const explicitCriteria = (effVerified.criteria ?? []).map((c) => {
          const rawEids = [...(c.evidenceIds ?? [])].map((x) => x.trim()).filter(Boolean);
          const bound = rawEids.map((eid) => formatBoundEvidenceRef("criterion", tid, ep, plan.planRevision, dRev, eid));
          return compact({ id: c.id, result: c.result, evidenceRefs: [...bound, ...(c.evidenceRefs ?? [])], rawEvidenceIds: rawEids.length ? rawEids : undefined, trustLevel: "untrusted" as const, gap: c.gap });
        });
        const receipt = evaluateStepAcceptance({
          goal, plan, waveId: wave.id, step, attemptNumber: ep, usedSource: step.activeSource, state: "ready",
          summary: sum, deliverable: effVerified.deliverable, assetId: effVerified.assetId, explicitCriteria, pendingEffects: [],
          isEvidenceReadable: isEvRead, readEvidenceText: readEvTxt, evidenceTextById: liveVerifier?.evidenceTextById, evidenceTexts: liveVerifier?.evidenceTexts, now,
        });
        const forgotten = forgottenForScope(personalDoc, goal.projectId ?? null);
        const scanTexts = [sum, effVerified.deliverable, ...(effVerified.assetId ? [readEvTxt?.(effVerified.assetId)] : []), ...(liveVerifier?.evidenceTexts ?? [])];
        if (forgotten.length && scanTexts.some((t) => Boolean(t && findMatchingForgottenTerm(t, forgotten)))) {
          receipt.verdict = "unverifiable"; receipt.summary = "启动对账发现证据包含用户已遗忘/撤销的内容，拒绝自动签发验收。";
        }
        if (receipt.verdict === "accepted" && liveVerifier && !(await liveVerifier.verifyBatchAlive(true))) {
          receipt.verdict = "blocked"; receipt.summary = "启动对账最终批量核验发现引用账本事件已被删除或版本变更，拒绝签发验收。";
        }
        Object.assign(step, version, { latestReceipt: receipt });
        if (!priorHardBreaker && plan.circuitBreaker?.triggerKind === "unknown_external_effect") { delete plan.circuitBreaker; delete plan.circuitBreakerReason; }
        if (receipt.verdict === "accepted" && !priorHardBreaker) {
          markAttemptHistoryOutcome(step, undefined, "accepted", now);
          Object.assign(step, { status: "accepted" as const, checkpointSummary: sum, assetId: effVerified.assetId, deliverableRevision: receipt.deliverableRevision, verifiedEvidenceRefs: receipt.criteria.flatMap((c) => c.evidenceRefs) });
          delete step.lastError;
          const { waveCompleted, goalCompleted } = evaluateWaveBarrier(plan, wave);
          if (!waveCompleted && wave.status === "blocked" && !plan.circuitBreaker) wave.status = stillBackupFrozen ? "paused" : "running";
          if (!goalCompleted && !plan.circuitBreaker) plan.status = stillBackupFrozen ? "paused" : "active";
          appendGoalCheckpointInDoc(continuityDoc, { goalId: goal.id, summary: sum, assetId: effVerified.assetId, madeProgress: true, status: goalCompleted ? "completed" : (stillBackupFrozen ? "paused" : "active"), now });
        } else {
          markAttemptHistoryOutcome(step, undefined, "circuit_broken", now);
          step.lastError = receipt.summary ?? plan.circuitBreakerReason ?? `外部动作 ${p.externalEffectKey} 已生效，但其余验收条件尚未满足`;
          await tripCircuitBreakerInTx(tx, goal, plan, wave, step, { kind: priorHardBreaker ? plan.circuitBreaker!.triggerKind : "consecutive_no_progress", missing: step.lastError, stepStatus: "blocked", now });
        }
        bumpEpochInMemory(doc); return "applied" as const;
      }
      if (led && led.status !== "applied") Object.assign(led, { status: "reconcile_required" as const, lastReason: effVerified.reason, updatedAt: now });
      if (step && wave) {
        clearStepRes();
        await tripCircuitBreakerInTx(tx, goal, plan, wave, step, {
          kind: "unknown_external_effect", missing: `外部动作 ${p.externalEffectKey} 状态不明（${effVerified.reason ?? "无法核实外部是否已生效"}），已禁止盲目重放`, stepStatus: "reconcile_required", now,
        });
      }
      bumpEpochInMemory(doc); return "unknown_blocked" as const;
    }, ctx));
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
  const explicitIds = extractExplicitWorkTargetIds(verifiedEntry.text);
  const mentionsSelfId = containsExactGoalId(verifiedEntry.text, goal.id) || explicitIds.some((t) => explicitTokenMatchesGoalId(t, goal.id));
  const mentionsForeignId = explicitIds.some((t) => !explicitTokenMatchesGoalId(t, goal.id));
  if (explicitIds.length > 0 && (!mentionsSelfId || (mentionsForeignId && SINGLE_ONLY_MODIFIER_RE.test(verifiedEntry.text)))) {
    throw new KuloHttpError(403, "confirm_target_mismatch", `用户确认消息明确指定了其他目标或任务 ID（${explicitIds.join(", ")}），拒绝串单恢复 '${goal.id}'。`);
  }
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
  const matchedOther = Object.values(continuityDoc.goals).some((o) => o.id !== goal.id && doesTextMatchGoalTarget(verifiedEntry.text, o, Object.values(continuityDoc.goals)));
  if (!allowBatchAll && matchedOther && (!matchedSelf || SINGLE_ONLY_MODIFIER_RE.test(verifiedEntry.text))) {
    throw new KuloHttpError(403, "confirm_target_mismatch", "用户确认消息指向其他目标，拒绝串单恢复当前目标。");
  }
  if (!allowBatchAll && frozenOrCyclePeers.length > 1 && !matchedSelf) {
    throw scheduleAuthorityDenied("存在多个备份冻结目标时，用户消息必须明确指定目标 ID、唯一标题或声明“恢复全部冻结目标”。");
  }
  const eidKey = String(input.confirmedByEntryId), priorConsume = doc.consumedGoalReconfirmEntries?.[eidKey], priorGoalId = doc.consumedConfirmEntryIds?.[eidKey];
  if (priorGoalId && (priorGoalId.startsWith("wake:") || priorGoalId.startsWith("cancel_wake:"))) {
    throw scheduleAuthorityDenied("该用户确认消息已被普通唤醒操作消费，禁止跨类型复用解冻 Goal。");
  }
  if ((priorConsume && !priorConsume.allowBatchAll && !allowBatchAll) || (priorGoalId && priorGoalId !== goal.id && !allowBatchAll && !priorConsume?.allowBatchAll)) {
    throw scheduleAuthorityDenied("单条单目标恢复确认消息仅限一次性绑定消费，禁止复用同一条消息解冻其他独立 Goal。");
  }
  const recordedFreezeEpoch = goal.frozenHighwaterEpoch ?? doc.committedEpoch;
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
  doc.consumedConfirmEntryIds ??= {}; doc.consumedConfirmEntryIds[eidKey] ??= goal.id;
  doc.consumedGoalReconfirmEntries ??= {};
  doc.consumedGoalReconfirmEntries[eidKey] = {
    goalId: priorConsume?.goalId ?? goal.id, goalIds: [...new Set([...(priorConsume?.goalIds ?? []), goal.id])],
    allowBatchAll: Boolean(priorConsume?.allowBatchAll || allowBatchAll), freezeEpoch: recordedFreezeEpoch, restoredGeneration: goal.generation,
  };
  const wakeMatchesGoal = (w: Readonly<PendingOwnerWakeRecord>): boolean => {
    if ((!w.targetKind || w.targetKind === "goal") && (w.targetKey === `goal:${goal.id}` || w.targetKey === goal.id)) return true;
    const cbM = /^checkback:(.+):([1-9]\d*)$/.exec(w.key);
    return Boolean(cbM?.[1] && continuityDoc.checkBacks[cbM[1]]?.goalId === goal.id);
  };
  const patchWakeForGoal = (w: FreezableWake) => {
    setWakeBackupFrozenFlag(w, false); w.authEpoch = goal.authEpoch;
    if (w.backstageEvent) w.backstageEvent.authEpoch = goal.authEpoch;
    if (w.wakeInstruction) w.wakeInstruction.authEpoch = goal.authEpoch;
  };
  handoffDoc.pendingWakes ??= {};
  for (const lw of Object.values(handoffDoc.pendingWakes)) if (lw && lw.status !== "dispatched" && wakeMatchesGoal(lw)) patchWakeForGoal(lw as FreezableWake);
  if (doc.frozenPendingWakes) {
    for (const [wk, fw] of Object.entries(doc.frozenPendingWakes)) {
      if (!wakeMatchesGoal(fw)) continue;
      const rest = clone(fw) as FreezableWake; rest.status = "pending"; delete rest.dispatchLeaseId; delete rest.dispatchClaimedAt;
      patchWakeForGoal(rest); handoffDoc.pendingWakes[wk] = rest; delete doc.frozenPendingWakes[wk];
    }
    if (!Object.keys(doc.frozenPendingWakes).length) delete doc.frozenPendingWakes;
  }
  Object.assign(goal, { status: "active" as const, revision: goal.revision + 1, updatedAt: now });
  if (plan) {
    if (plan.circuitBreaker?.triggerKind === "unknown_external_effect") { delete plan.circuitBreaker; delete plan.circuitBreakerReason; }
    for (const w of plan.waves) if (w.status !== "completed") {
      for (const s of plan.waves[w.index]?.waveSteps ?? w.waveSteps) if (s.status === "paused") s.status = s.reworkCount > 0 ? "rework_pending" : "pending";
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
  clearGlobalBackupFreezeIfNoGoalsFrozen(doc, continuityDoc);
  continuityDoc.revision += 1; bumpEpochInMemory(doc);
  return compact({ goal: clone(goal), plan: plan ? clone(plan) : undefined });
}

export async function reconfirmRestoredWakeInTx(
  tx: Tx, input: { wakeKey: string; confirmedByEntryId: number; conversationId?: number; topicId?: string; now?: number },
): Promise<{ unfreezedWakeKeys: string[] }> {
  const verifiedEntry = await verifyForegroundUserEntryInTx(tx, input.conversationId, input.confirmedByEntryId, "重确认恢复旧备份后的待派发唤醒");
  const needle = input.wakeKey.trim();
  if (!needle) throw new KuloHttpError(400, "invalid_wake_key", "wakeKey 不能为空。");
  if (!hasExplicitWakeReconfirmIntent(verifiedEntry.text, needle)) throw scheduleAuthorityDenied("用户消息未包含明确的恢复或解冻待派发唤醒意图。");
  const explicitIds = extractExplicitWorkTargetIds(verifiedEntry.text).filter((id) => !/^topic:/i.test(id));
  if (explicitIds.length > 0 && !explicitIds.some((id) => wakeNeedleMatchesId(id, needle))) {
    throw new KuloHttpError(403, "wake_target_mismatch", `用户确认消息指定了其他目标（${explicitIds.join(", ")}），与待解冻唤醒 '${needle}' 不匹配。`);
  }
  const [{ doc, continuityDoc }, handoffDoc, stateDoc, saDoc] = await Promise.all([
    loadConvergenceDocsInTx(tx), tx.doc(WorkHandoffDoc), tx.doc(KuloStateDoc), tx.doc(SettingsAssistantDoc),
  ]);
  ensureWorkHandoffState(handoffDoc);
  const caller = resolveScheduleCallerFromState(stateDoc, { conversationId: verifiedEntry.conversationId, isAutomaticTurn: false });
  if (caller.isWorker || caller.isAutomaticTurn || isActiveSettingsConversation(verifiedEntry.conversationId, saDoc)) throw scheduleAuthorityDenied();
  const callerTopicId = resolveCallerWakeTopicScope(stateDoc, verifiedEntry.conversationId, input.topicId);
  const minAfterEid = doc.frozenAfterEntryIdByConv?.[String(verifiedEntry.conversationId)] ?? 0;
  if (input.confirmedByEntryId <= minAfterEid) throw scheduleAuthorityDenied("唤醒恢复重确认必须使用备份冻结之后的新前台用户确认消息。");
  const isBatchWakeIntent = !SINGLE_ONLY_MODIFIER_RE.test(verifiedEntry.text) && BATCH_WAKE_RECONFIRM_RE.test(verifiedEntry.text);
  const eidKey = String(input.confirmedByEntryId), priorWakeOrGoal = doc.consumedConfirmEntryIds?.[eidKey];
  if (doc.consumedGoalReconfirmEntries?.[eidKey] || (priorWakeOrGoal && priorWakeOrGoal !== `wake:${needle}` && !(isBatchWakeIntent && priorWakeOrGoal.startsWith("wake:")))) {
    throw scheduleAuthorityDenied("单条确认消息仅限一次性绑定消费，禁止复用同一条消息解冻其他唤醒或目标。");
  }
  let sawOutOfScopeMatch = false;
  const matchedEntries: Array<[string, FreezableWake, boolean]> = [];
  handoffDoc.pendingWakes ??= {};
  for (const [wk, fw] of Object.entries(doc.frozenPendingWakes ?? {})) {
    if (!doesWakeRecordMatchNeedle(wk, fw, needle, explicitIds)) continue;
    if (!isWakeAllowedInCallerScope(fw, stateDoc, callerTopicId, verifiedEntry.text)) { sawOutOfScopeMatch = true; continue; }
    matchedEntries.push([wk, fw, true]);
  }
  for (const [wk, lw] of Object.entries(handoffDoc.pendingWakes)) {
    if (!lw || !(lw as FreezableWake).backupFrozen || matchedEntries.some(([k]) => k === wk)) continue;
    if (!doesWakeRecordMatchNeedle(wk, lw, needle, explicitIds)) continue;
    if (!isWakeAllowedInCallerScope(lw, stateDoc, callerTopicId, verifiedEntry.text)) { sawOutOfScopeMatch = true; continue; }
    matchedEntries.push([wk, lw as FreezableWake, false]);
  }
  if (!matchedEntries.length) {
    if (sawOutOfScopeMatch) throw new KuloHttpError(403, "wake_scope_mismatch", "禁止跨话题或跨会话解冻其他会话的备份冻结唤醒。");
    throw new KuloHttpError(404, "frozen_wake_not_found", "未找到匹配的备份冻结待派发唤醒。");
  }
  const distinctBaseKeys = new Set(matchedEntries.map(([, w]) => w.key));
  if (distinctBaseKeys.size > 1 && !isBatchWakeIntent) {
    throw new KuloHttpError(403, "ambiguous_wake_reconfirm_target", "解冻多个独立冻结唤醒必须由用户明确声明恢复全部冻结提醒，或指定单个具体的 wakeKey。");
  }
  const unfreezedWakeKeys: string[] = [];
  for (const [wk, fw, fromFrozenMap] of matchedEntries) {
    if (fromFrozenMap) {
      const rest = clone(fw) as FreezableWake; rest.status = "pending"; delete rest.dispatchLeaseId; delete rest.dispatchClaimedAt;
      setWakeBackupFrozenFlag(rest, false);
      handoffDoc.pendingWakes[wk] = rest; delete doc.frozenPendingWakes![wk];
    } else {
      setWakeBackupFrozenFlag(fw, false);
    }
    if (!unfreezedWakeKeys.includes(wk)) unfreezedWakeKeys.push(wk);
  }
  doc.consumedConfirmEntryIds ??= {}; doc.consumedConfirmEntryIds[eidKey] = `wake:${needle}`;
  if (doc.frozenPendingWakes && !Object.keys(doc.frozenPendingWakes).length) delete doc.frozenPendingWakes;
  handoffDoc.grantRevisionSeq = (handoffDoc.grantRevisionSeq ?? 0) + 1;
  clearGlobalBackupFreezeIfNoGoalsFrozen(doc, continuityDoc);
  continuityDoc.revision += 1; bumpEpochInMemory(doc);
  return { unfreezedWakeKeys };
}

export async function cancelFrozenPendingWakeInTx(
  tx: Tx, input: { wakeKey: string; confirmedByEntryId?: number; conversationId?: number; topicId?: string; requireUserConfirmation?: boolean; now?: number },
): Promise<{ cancelledWakeKeys: string[] }> {
  const needle = input.wakeKey.trim();
  const mustVerifyUser = Boolean(input.requireUserConfirmation || input.confirmedByEntryId !== undefined || input.conversationId !== undefined);
  const [{ doc, continuityDoc }, handoffDoc, stateDoc, saDoc] = await Promise.all([
    loadConvergenceDocsInTx(tx), tx.doc(WorkHandoffDoc), tx.doc(KuloStateDoc), tx.doc(SettingsAssistantDoc),
  ]);
  ensureWorkHandoffState(handoffDoc);
  let verifiedText = "", callerTopicId = "root", eidKey: string | undefined, explicitCancelIds: string[] = [];
  if (mustVerifyUser) {
    if (!needle) throw new KuloHttpError(400, "invalid_wake_key", "wakeKey 不能为空。");
    const verifiedEntry = await verifyForegroundUserEntryInTx(tx, input.conversationId, input.confirmedByEntryId, "取消或清理备份冻结唤醒", { allowCancelVerb: true });
    verifiedText = verifiedEntry.text;
    if (!hasExplicitWakeCancelIntent(verifiedText, needle)) {
      throw scheduleAuthorityDenied("用户消息未包含明确的取消或删除备份冻结提醒/唤醒意图，拒绝删除。");
    }
    explicitCancelIds = extractExplicitWorkTargetIds(verifiedText).filter((id) => !/^topic:/i.test(id));
    if (explicitCancelIds.length > 0 && !explicitCancelIds.some((id) => wakeNeedleMatchesId(id, needle))) {
      throw new KuloHttpError(403, "wake_target_mismatch", `用户消息指定了其他目标或代次（${explicitCancelIds.join(", ")}），与待取消唤醒 '${needle}' 不匹配。`);
    }
    const caller = resolveScheduleCallerFromState(stateDoc, { conversationId: verifiedEntry.conversationId, isAutomaticTurn: false });
    if (caller.isWorker || caller.isAutomaticTurn || isActiveSettingsConversation(verifiedEntry.conversationId, saDoc)) throw scheduleAuthorityDenied();
    callerTopicId = resolveCallerWakeTopicScope(stateDoc, verifiedEntry.conversationId, input.topicId);
    const minAfterEid = doc.frozenAfterEntryIdByConv?.[String(verifiedEntry.conversationId)] ?? 0;
    if ((input.confirmedByEntryId ?? 0) <= minAfterEid) throw scheduleAuthorityDenied("取消冻结唤醒必须使用备份冻结之后的新前台用户确认消息。");
    eidKey = String(input.confirmedByEntryId);
    const isBatchCancelEarly = !SINGLE_ONLY_MODIFIER_RE.test(verifiedText) && BATCH_WAKE_CANCEL_RE.test(verifiedText);
    const priorConsumed = doc.consumedConfirmEntryIds?.[eidKey];
    if (doc.consumedGoalReconfirmEntries?.[eidKey] || (priorConsumed && priorConsumed !== `cancel_wake:${needle}` && !(isBatchCancelEarly && priorConsumed.startsWith("cancel_wake:")))) {
      throw scheduleAuthorityDenied("单条用户消息仅限一次性绑定消费，禁止跨目标或跨操作复用。");
    }
  }
  const candidates = new Map<string, FreezableWake>();
  let sawOutOfScope = false;
  for (const [wk, fw] of Object.entries(doc.frozenPendingWakes ?? {})) {
    if (!doesWakeRecordMatchNeedle(wk, fw, needle, explicitCancelIds)) continue;
    if (mustVerifyUser && !isWakeAllowedInCallerScope(fw, stateDoc, callerTopicId, verifiedText)) { sawOutOfScope = true; continue; }
    candidates.set(wk, fw);
  }
  for (const [wk, lw] of Object.entries(handoffDoc.pendingWakes ?? {})) {
    if (!lw || !(lw as FreezableWake).backupFrozen || !doesWakeRecordMatchNeedle(wk, lw, needle, explicitCancelIds)) continue;
    if (mustVerifyUser && !isWakeAllowedInCallerScope(lw, stateDoc, callerTopicId, verifiedText)) { sawOutOfScope = true; continue; }
    candidates.set(wk, lw as FreezableWake);
  }
  if (mustVerifyUser) {
    if (candidates.size === 0 && sawOutOfScope) throw new KuloHttpError(403, "wake_scope_mismatch", "禁止跨话题或跨会话取消其他会话的备份冻结唤醒。");
    if (candidates.size === 0) throw new KuloHttpError(404, "wake_target_mismatch", `未找到匹配代次与键名 '${needle}' 的备份冻结待派发唤醒。`);
    const distinctKeys = new Set([...candidates.values()].map((w) => w.key));
    const isBatchCancel = !SINGLE_ONLY_MODIFIER_RE.test(verifiedText) && BATCH_WAKE_CANCEL_RE.test(verifiedText);
    if (distinctKeys.size > 1 && !isBatchCancel) {
      throw new KuloHttpError(403, "ambiguous_wake_cancel_target", "取消多个独立冻结唤醒必须由用户明确声明取消全部冻结提醒，或指定单个具体的 wakeKey。");
    }
  }
  const cancelledWakeKeys = [...candidates.keys()];
  for (const wk of cancelledWakeKeys) {
    delete doc.frozenPendingWakes?.[wk];
    delete handoffDoc.pendingWakes?.[wk];
  }
  if (doc.frozenPendingWakes && !Object.keys(doc.frozenPendingWakes).length) delete doc.frozenPendingWakes;
  if (eidKey && cancelledWakeKeys.length > 0) {
    doc.consumedConfirmEntryIds ??= {}; doc.consumedConfirmEntryIds[eidKey] = `cancel_wake:${needle}`;
  }
  if (cancelledWakeKeys.length) {
    handoffDoc.grantRevisionSeq = (handoffDoc.grantRevisionSeq ?? 0) + 1;
    clearGlobalBackupFreezeIfNoGoalsFrozen(doc, continuityDoc);
    continuityDoc.revision += 1; bumpEpochInMemory(doc);
  }
  return { cancelledWakeKeys };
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
  const stage1 = await harness.commit(async (tx) => {
    if (!Number.isSafeInteger(input.confirmedByEntryId) || input.confirmedByEntryId <= 0) {
      throw scheduleAuthorityDenied("确认应用 relationship.md 演进提案必须绑定真实前台用户消息条目凭据。");
    }
    const callerEntry = await tx.entry(input.confirmedByEntryId as EntryId);
    if (!callerEntry || Number(callerEntry.conversationId) !== input.conversationId || !(KuloUserEntry.is(callerEntry) || UserEntry.is(callerEntry)) || isAutomaticScheduleTurnEntry(callerEntry)) {
      throw scheduleAuthorityDenied("确认应用 relationship.md 演进提案关联的消息条目不存在、跨会话或并非真实前台用户消息。");
    }
    const callerText = extractUserEntryPlainText(callerEntry).trim();
    if (!callerText || hasNegatedOrUndecidedActionClause(callerText, "relationship_approve")) {
      throw scheduleAuthorityDenied("用户消息包含拒绝、否定或未决定意图，或缺少明确前台确认指令，拒绝改写 relationship.md。");
    }
    const [doc, personalDoc] = await Promise.all([tx.doc(GoalConvergenceDoc), tx.doc(PersonalityDoc)]);
    ensureGoalConvergenceState(doc);
    const prop = doc.relationshipProposals[input.proposalId]
      ?? (input.confirmToken?.trim() ? Object.values(doc.relationshipProposals).find((p) => p.confirmToken === input.confirmToken!.trim()) : undefined);
    if (!prop || (input.proposalId && prop.id !== input.proposalId)) throw new KuloHttpError(404, "relationship_proposal_not_found", "演进提案不存在。");
    if ((prop.status !== "pending_confirmation" && prop.status !== "applying") || !prop.confirmToken) {
      throw new KuloHttpError(409, "relationship_proposal_settled", "该演进提案已处理或一次性确认凭据已消费，不可重复应用。");
    }
    if (prop.conversationId !== input.conversationId) throw scheduleAuthorityDenied("禁止跨会话确认协作关系演进提案。");
    const assertValidCredentialsAndContent = () => {
      if (!input.confirmToken?.trim() || !input.expectedPayloadHash?.trim()) throw new KuloHttpError(403, "relationship_confirm_credentials_required", "确认应用协作关系演进提案必须提供非空的一次性 confirmToken 与 expectedPayloadHash。");
      const recomputedDiff = buildUnifiedMarkdownDiff(prop.baseContent, prop.proposedContent);
      if (recomputedDiff !== prop.unifiedDiff || sha256Hex(recomputedDiff) !== prop.payloadHash || input.expectedPayloadHash.trim() !== prop.payloadHash || input.confirmToken.trim() !== prop.confirmToken) {
        throw new KuloHttpError(409, "relationship_proposal_tampered", "提案内容、确认凭据或版本摘要已被篡改，拒绝写入 relationship.md。");
      }
      if (findMatchingForgottenTerm(prop.proposedContent, forgottenForScope(personalDoc, null, "relationship"))) throw new KuloHttpError(409, "forgotten_term_conflict", "提案包含用户已撤销遗忘的词条，拒绝写入 relationship.md。");
    };
    const targetSha = prop.targetSha256 ?? sha256Hex(prop.proposedContent);
    const expSha = prop.expectedRelationshipSha256 !== undefined ? prop.expectedRelationshipSha256 : prop.expectedSha256;
    const minEid = prop.minConfirmEntryId ?? prop.proposedByEntryId ?? 0;

    // Cross-turn recovery of an already-approved `applying` proposal (P3-06 Fix 3):
    const persistedApprovalEid = prop.applyingByEntryId ?? prop.confirmedByEntryId;
    if (prop.status === "applying" && persistedApprovalEid !== undefined && persistedApprovalEid > minEid) {
      assertValidCredentialsAndContent();
      const origVerified = await verifyForegroundUserEntryInTx(tx, input.conversationId, persistedApprovalEid, "复核 relationship.md 原批准消息");
      if (hasNegatedOrUndecidedActionClause(origVerified.text, "relationship_approve") || !hasExplicitRelationshipApprovalIntent(origVerified.text, prop.id, prop.confirmToken, prop)) {
        throw scheduleAuthorityDenied("原持久化批准消息无效或未包含明确批准意图，拒绝对账恢复。");
      }
      const prevConsumedOrig = doc.consumedRelationshipConfirmEntries?.[String(persistedApprovalEid)];
      if (prevConsumedOrig && prevConsumedOrig !== prop.id) throw scheduleAuthorityDenied("原确认消息已被其他提案消费，拒绝对账恢复。");
      for (const m of callerText.matchAll(/\brelprop[-_][A-Za-z0-9_-]+/gu)) if (m[0] !== prop.id) throw new KuloHttpError(403, "proposal_target_mismatch", "当前用户消息明确指向其他演进提案 ID，拒绝对账恢复当前提案。");
      for (const m of callerText.matchAll(/\breltok[-_][A-Za-z0-9_-]+/gu)) if (m[0] !== prop.confirmToken) throw new KuloHttpError(403, "proposal_target_mismatch", "当前用户消息明确指向其他确认凭据，拒绝对账恢复当前提案。");
      if (liveDisk.exists && liveDisk.version.sha256 === targetSha) {
        delete prop.confirmToken; delete prop.applyingByEntryId;
        doc.consumedRelationshipConfirmEntries ??= {}; doc.consumedRelationshipConfirmEntries[String(persistedApprovalEid)] = prop.id;
        Object.assign(prop, { status: "applied" as const, confirmedByEntryId: persistedApprovalEid, appliedAt: now, updatedAt: now });
        personalDoc.relationshipStatus.lastUpdatedAt = now;
        bumpEpochInMemory(doc);
        const recoveredSaved: IdentitySaved = prop.lastSavedReceipt ?? {
          file: "relationship.md", version: liveDisk.version, backupId: liveDisk.lastBackup?.backupId ?? null,
          unchanged: false, metadata: { operation: "save", summary: prop.summary, savedAt: new Date(now).toISOString(), restoredMissing: false },
        };
        return { recovered: true as const, settleConfirmEid: persistedApprovalEid, proposal: clone(prop), saved: recoveredSaved };
      }
      if (liveDisk.version.sha256 !== expSha) throw new KuloHttpError(409, "relationship_version_conflict", "磁盘 relationship.md 当前内容已变化（SHA-256 不匹配），请基于最新版本重新生成提案。");
      prop.targetSha256 = targetSha; prop.updatedAt = now; bumpEpochInMemory(doc);
      return { recovered: false as const, settleConfirmEid: persistedApprovalEid, proposal: clone(prop) };
    }

    if (input.confirmedByEntryId <= minEid) throw scheduleAuthorityDenied("协作关系演进提案必须由提案展示之后的新一轮前台用户消息确认，严禁同回合自提自批。");
    if (!hasExplicitRelationshipApprovalIntent(callerText, prop.id, prop.confirmToken, prop)) throw scheduleAuthorityDenied("用户消息未包含明确的协作关系修改批准意图，拒绝改写 relationship.md。");
    assertValidCredentialsAndContent();
    const prevConsumedFor = doc.consumedRelationshipConfirmEntries?.[String(input.confirmedByEntryId)];
    if (prevConsumedFor && prevConsumedFor !== prop.id) throw scheduleAuthorityDenied("单条确认消息仅能绑定消费一项协作关系演进提案，禁止复用同一消息批量应用其他提案。");
    assertRelationshipProposalTargetMatches(callerText, prop, doc.relationshipProposals);
    if (liveDisk.version.sha256 !== expSha) throw new KuloHttpError(409, "relationship_version_conflict", "磁盘 relationship.md 当前内容已变化（SHA-256 不匹配），请基于最新版本重新生成提案。");
    Object.assign(prop, { status: "applying" as const, targetSha256: targetSha, renderedTargetContent: prop.proposedContent, applyingByEntryId: input.confirmedByEntryId, updatedAt: now });
    bumpEpochInMemory(doc);
    return { recovered: false as const, settleConfirmEid: input.confirmedByEntryId, proposal: clone(prop) };
  }, ctx);
  if (stage1.recovered) {
    await syncContinuityHighwaterAfterCommit(harness, input.stateDir, now, ctx);
    return { proposal: stage1.proposal, saved: stage1.saved };
  }
  const locked = stage1.proposal, settleEid = stage1.settleConfirmEid;
  const expected: IdentityVersion = { directoryRevision: locked.directoryRevision, sha256: locked.expectedRelationshipSha256 ?? locked.expectedSha256 };
  const saved = await identityFiles.saveRelationship({ expected, content: locked.proposedContent, summary: locked.summary });
  const settled = await harness.commit(async (tx) => {
    const [doc, personalDoc] = await Promise.all([tx.doc(GoalConvergenceDoc), tx.doc(PersonalityDoc)]);
    ensureGoalConvergenceState(doc);
    const live = doc.relationshipProposals[locked.id]!;
    delete live.confirmToken; delete live.applyingByEntryId;
    doc.consumedRelationshipConfirmEntries ??= {};
    doc.consumedRelationshipConfirmEntries[String(settleEid)] = live.id;
    Object.assign(live, { status: "applied" as const, confirmedByEntryId: settleEid, lastSavedReceipt: saved, appliedAt: now, updatedAt: now });
    if (!saved.unchanged) personalDoc.relationshipStatus.lastUpdatedAt = now;
    bumpEpochInMemory(doc); return clone(live);
  }, ctx);
  await syncContinuityHighwaterAfterCommit(harness, input.stateDir, now, ctx);
  return { proposal: settled, saved };
}
