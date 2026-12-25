import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import type { ConversationId, Harness, Tx } from "@earendil-works/pi-durable";
import type * as P from "@kulo/protocol";
import type { IdentitySaved, IdentityVersion } from "@kulo/protocol";
import type { AssistantLedger } from "./assistant-ledger.js";
import { AssistantDoc } from "./assistant-state.js";
import { KuloHttpError } from "./core/errors.js";
import { compact } from "./core/validation.js";
import {
  BACKUP_RESTORE_PAUSE_REASON, buildHubWaveEvidenceVerifier, bumpEpochInMemory,
  computeCombinedContinuityDigest, computeCombinedContinuityDigestV1, computeCombinedContinuityEpoch,
  CONTINUITY_DIGEST_VERSION, ensureGoalConvergenceState, evaluateStepAcceptance, evaluateWaveBarrier,
  GoalConvergenceDoc, hasPendingGoalExternalEffectInDoc, inspectLiveGoalAndSourceAuthInTx,
  isLiveGoalAuthValidInTx, isPlanBackupFrozen, locateWaveAndStep, markAttemptHistoryOutcome,
  mkStepAttachment, parseContinuityTicketRef, readContinuityHighwater, REJECT_CONFIRM_RE, sha256Hex,
  syncContinuityHighwaterAfterCommit, verifyForegroundUserEntryInTx,
  type CircuitBreakerTriggerKind, type ExternalEffectVerificationOutcome, type FreezableCheckBackRecord,
  type FreezableGoalRecord, type FreezableWorkContinuityState, type GoalConvergenceDurableState,
  type GoalWave, type GoalWavePlan, type GoalWavePlanStatus, type GoalWaveStep, type GoalWaveStepStatus,
  type RelationshipEvolutionProposal, type RelationshipFactInput,
} from "./goal-convergence-helpers.js";
import { isUneditedIdentityPlaceholder, type KuloIdentityFiles } from "./identity-files.js";
import { isSafeMemoryText } from "./memory-helpers.js";
import { checkRelationshipAntiWipe, findMatchingForgottenTerm, PersonalityDoc, stripAllForgottenTermsFromMarkdown } from "./personality.js";
import { forgottenForScope } from "./personality-doc.js";
import { admitProactiveDeliveryInTx, allocateProactiveGenerationInTx, type ProactiveDeliveryRecord } from "./proactive-delivery.js";
import { computeWorkTargetAuthEpoch, scheduleAuthorityDenied } from "./schedule-authority.js";
import { KuloStateDoc } from "./state.js";
import { BuiltinMemoryDoc } from "./summary-source-doc.js";
import type { KuloUploadStore } from "./uploads.js";
import { advanceCheckBackGenerationInDoc, appendGoalCheckpointInDoc, cloneContinuity as clone, continuityUid, ensureWorkContinuityState, MAX_CHECKPOINT_SUMMARY_CHARS, redactContinuitySummary, reqContinuityText, WorkContinuityDoc, type GoalRecord, type WorkContinuityDurableState } from "./work-continuity-doc.js";
import { ensureWorkHandoffState, lookupGrantAlias, WorkHandoffDoc, type PendingOwnerWakeRecord } from "./work-handoff.js";
import { computeDeliverableRevision, formatBoundEvidenceRef } from "./work-verification.js";

const PSYCH_EVAL_RE = /(?:依恋类型|人格障碍|心理画像|自恋型|讨好型人格|焦虑型依恋|精神分析|neurotic|narcissis|attachment\s+style)/iu;
const NEGATED_INTENT_RE = /(?:不(?:要|用|必|同意|确认|批准|应用|保存|改|更新|恢复|继续|执行)|别(?:改|存|保存|应用|更新|恢复|继续|执行)|暂不|先不|先别|算了|取消|拒绝|撤回|\b(?:do\s+not|don't|never|no|not|cancel|reject|decline|hold\s+off|wait)\b)/iu;
const INTERROGATIVE_RE = /[?？]|(?:吗|呢|星期几|几点|什么意思|怎么弄|为什么|怎么样|如何)\s*$/u;
const REL_RECEIPT_OR_DEFER_RE = /(?:确认\s*收到|已\s*收到|收到[^\n。；;]{0,24}?(?:提案|方案|更新|约定|偏好|草稿)|知悉|知道了|了解了|先收下|稍后|回头|晚点|待会|改天|以后|之后再|再看|先看(?:一下|看)?|先放(?:着|一放)?|暂不|缓一缓|等等再|\b(?:later|noted|got\s+it|received|acknowledge(?:\s+receipt)?|check\s+later|review\s+later|look\s+at\s+(?:it|this)\s+later|hold\s+on)\b)/iu;
const REL_ADOPTION_APPROVE_RE = /(?:同意(?:\s*(?:按此|修改|更新|写入|采纳|应用|保存|生效|这条|该|上述|此|提案|方案|协作))?|确认\s*(?:同意|批准|更新|修改|写入|应用|采纳|保存|生效|落地)|批准(?:\s*(?:修改|更新|写入|应用|采纳|保存|关系提案|协作关系|这条|该|提案|方案))?|采纳(?:\s*(?:并|这条|该|提案|方案|更新|修改))?|(?:请|正式|直接|立即)\s*(?:应用|写入|采纳)\s*(?:这条|该|上述)?(?:提案|方案|关系|约定|偏好)|按(?:这个|此|上述)(?:改|更新|修改|保存|写入|应用)|就这么(?:改|更新|定|保存)|\b(?:approve(?:\s+and\s+(?:apply|save))?|confirm\s+(?:and\s+)?(?:apply|update|save|write|adopt)|agree\s+to\s+(?:apply|update|save|adopt)|apply\s+(?:this|the)\s+(?:relationship\s+)?(?:proposal|update))\b)/iu;
const REL_NON_PROPOSAL_ARTIFACT_RE = /(?:会议纪要|纪要|周报(?!习惯|偏好)|日报(?!习惯|偏好)|月报(?!习惯|偏好)|笔记|文档草稿|报告草稿|附件|表格|截图|代码|保存这(?:份|篇|段)(?!\s*(?:协作关系|关系提案|偏好提案|协作约定))|\b(?:meeting\s+(?:notes|minutes)|save\s+this\s+(?:note|report|document|draft|file))\b)/iu;
const REL_EXPLICIT_TARGET_RE = /(?:relationship\.md|协作关系|关系(?:演进)?提案|关系更新|协作(?:约定|偏好|习惯)|相处(?:习惯|偏好|方式)|(?:长期|汇报|沟通|工作)(?:偏好|习惯)|演进提案|(?:这条|该|上述|当前)(?:提案|习惯|偏好|约定)|\b(?:relationship\s+(?:proposal|document|agreement|update|evolution)|collaboration\s+(?:proposal|agreement|preference|habit))\b)/iu;
const REL_GENERIC_STOPWORDS_RE = /(?:更新|修改|新增|记录|长期|已确认|用户|协作|项目|工作|沟通|日常|关系|偏好|习惯|约定|提案|方案|格式|方式|常规|请|的|和|与|在|中|把|按|将)/gu;
const GOAL_RECONFIRM_ACTION_RE = /(?:恢复|解冻|重新确认|重新启用|重启|继续(?:执行|推进|跟进|运行|恢复)|确认(?:恢复|继续|执行|解冻)|\b(?:reconfirm|unfreeze|resume|restart|continue\s+(?:executing|running|the\s+goal|goal|task))\b)/iu;
const GOAL_RECONFIRM_NOUN_RE = /(?:目标|任务|计划|波次|复查|唤醒|提醒|冻结|备份|\b(?:goal|goals|task|tasks|plan|wave|check[-_ ]?back|wake|wakes|frozen|restored)\b)/iu;
const GOAL_RECONFIRM_JOKE_RE = /(?:讲(?:个|刚才的|一个)?笑话|讲故事|聊(?:天|刚才)|说刚才的话|\btell\s+(?:the\s+|a\s+)?joke\b)/iu;
const SINGLE_ONLY_MODIFIER_RE = /(?:^|[\s，,。；;：:])(?:只|仅|单独|唯独|先只)\s*(?:确认|恢复|解冻|启用|继续)|\b(?:only|just)\s+(?:resume|unfreeze|reconfirm|confirm)\b/iu;
const EXPLICIT_WORK_ID_RE = /\b(?:goal|g|wake|pw|cb|checkback|tkt|ticket|plan|wave|topic)[-_:/][A-Za-z0-9_:-]+|\b[A-Za-z]+[-_][A-Za-z0-9_-]*\d[A-Za-z0-9_-]*\b/giu;
const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function extractExplicitWorkTargetIds(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(EXPLICIT_WORK_ID_RE)) {
    const tok = m[0]?.trim();
    if (tok && !/^(?:utf-8|iso-8601|sha-256|zh-cn|en-us)$/i.test(tok)) out.push(tok);
  }
  return [...new Set(out)];
}

const explicitTokenMatchesGoalId = (tok: string, goalId: string): boolean => {
  const low = tok.toLowerCase(), gid = goalId.toLowerCase();
  return low === gid || low === `goal:${gid}`;
};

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
      if (extKey && doc.externalEffects[extKey] && doc.externalEffects[extKey]!.status !== "applied" && (!resId || doc.externalEffects[extKey]!.reservationId === resId)) {
        Object.assign(doc.externalEffects[extKey]!, { status: "not_applied" as const, updatedAt: now });
        delete doc.externalEffects[extKey]!.dispatchPhase;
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
  tx: Tx, input: { highwaterMaxEpoch?: number; markGlobalFrozen?: boolean; replicaToken?: string; stateDir?: string; now?: number } = {},
): Promise<{ frozenGoalIds: string[]; frozenPlanIds: string[]; frozenCheckBackIds: string[] }> {
  const [{ doc, continuityDoc }, handoffDoc, stateDoc, memDoc] = await Promise.all([
    loadConvergenceDocsInTx(tx), tx.doc(WorkHandoffDoc), tx.doc(KuloStateDoc), tx.doc(BuiltinMemoryDoc),
  ]);
  ensureWorkHandoffState(handoffDoc);
  const now = input.now ?? Date.now(), frozenGoalIds: string[] = [], frozenPlanIds: string[] = [];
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
        const notSent = s.inFlight?.dispatchPhase === "not_sent" && (!extKey || doc.externalEffects[extKey]?.dispatchPhase === "not_sent");
        if (!notSent && (s.status === "reconcile_required" || (extKey && !s.inFlight?.effectVerified))) {
          s.status = "reconcile_required"; hasUnknownEffect = true;
          if (extKey && doc.externalEffects[extKey]?.status === "in_flight") { doc.externalEffects[extKey]!.status = "reconcile_required"; doc.externalEffects[extKey]!.updatedAt = now; }
        } else if (!preserveBreaker) {
          if (notSent && extKey && doc.externalEffects[extKey]?.status === "in_flight") { doc.externalEffects[extKey]!.status = "not_applied"; delete doc.externalEffects[extKey]!.dispatchPhase; doc.externalEffects[extKey]!.updatedAt = now; }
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
  // Global Goal freeze applies ONLY when at least one Goal, Plan, or CheckBack is frozen; non-Goal wakes remain individually frozen via `w.backupFrozen` + `doc.frozenPendingWakes`!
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
    const rolledBack = highwater.corrupted || liveEpoch < highwater.maxEpoch || (highwater.maxEpoch > 0 && Boolean(highwater.lastStateDigest) && liveEpoch === highwater.maxEpoch && !sameEpochDigestMatch);
    const memRepTok = memDoc.unverifiedReplica ? String(memDoc.unverifiedReplica) : undefined;
    const unhandledReplica = Boolean(options.unverifiedReplica || doc.unverifiedReplica || (memRepTok && !doc.backupFrozen && doc.lastFrozenReplicaToken !== memRepTok));
    if (rolledBack || unhandledReplica) {
      const frozen = await freezeOnBackupRestoreInTx(tx, { highwaterMaxEpoch: highwater.corrupted ? liveEpoch : highwater.maxEpoch, replicaToken: memRepTok, now });
      return { mode: "backup_restore_frozen" as const, ...frozen, probes: [] as Probe[], autoCleaned: [] as ReconcileGoalConvergenceResult["reconciledEffects"] };
    }
    const autoCleaned = autoCleanNotSentReservationsInDoc(doc, now);
    const probes: Probe[] = [], seenProbeKeys = new Set<string>(autoCleaned.map((c) => c.externalEffectKey));
    let dirty = autoCleaned.length > 0;
    for (const plan of Object.values(doc.plans)) if (plan.status === "active" || plan.status === "blocked" || plan.status === "paused") {
      for (const w of plan.waves) for (const s of w.waveSteps) {
        const extKey = s.inFlight?.externalEffectKey ?? (s.status === "reconcile_required" ? s.externalEffectKey : undefined);
        if ((s.status === "in_flight" || s.status === "reconcile_required") && extKey && !s.inFlight?.effectVerified) {
          s.status = "reconcile_required"; dirty = true;
          const led = doc.externalEffects[extKey];
          if (led) { led.status = "reconcile_required"; led.updatedAt = now; }
          seenProbeKeys.add(extKey);
          probes.push(compact({
            goalId: plan.goalId, waveId: w.id, stepId: s.id, externalEffectKey: extKey,
            reservedGeneration: s.inFlight?.reservedGeneration ?? led?.reservedGeneration ?? 1,
            reservedAuthEpoch: s.inFlight?.reservedAuthEpoch ?? led?.reservedAuthEpoch ?? "",
            reservationId: s.inFlight?.reservationId ?? led?.reservationId,
            expectedEffectKind: s.inFlight?.expectedEffectKind ?? led?.expectedEffectKind ?? s.expectedEffectKind,
            expectedCanonicalTarget: s.inFlight?.expectedCanonicalTarget ?? led?.expectedCanonicalTarget ?? s.expectedCanonicalTarget,
            expectedOperationDigest: s.inFlight?.expectedOperationDigest ?? led?.expectedOperationDigest ?? s.expectedOperationDigest,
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
      if ((eff.status === "in_flight" || eff.status === "reconcile_required") && !seenProbeKeys.has(eff.externalEffectKey)) {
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
    const outcome = await harness.commit(async (tx) => {
      const [{ doc, continuityDoc }, stateDoc, asstDoc, handoffDoc, memDoc, personalDoc] = await Promise.all([
        loadConvergenceDocsInTx(tx), tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(WorkHandoffDoc), tx.doc(BuiltinMemoryDoc), tx.doc(PersonalityDoc),
      ]);
      const goal = continuityDoc.goals[p.goalId], plan = doc.plans[p.goalId], led = doc.externalEffects[p.externalEffectKey];
      const outKind = verified.status === "applied" ? ("applied" as const) : verified.status === "not_applied" ? ("not_applied" as const) : ("unknown_blocked" as const);
      if (!goal || !plan) {
        if (led) { led.status = verified.status === "applied" ? "applied" : verified.status === "not_applied" ? "not_applied" : "reconcile_required"; led.updatedAt = now; bumpEpochInMemory(doc); }
        return outKind;
      }
      let wave: GoalWave | undefined, step: GoalWaveStep | undefined;
      try { ({ wave, step } = locateWaveAndStep(plan, p.waveId, p.stepId)); } catch { /* step absent */ }
      const clearStepRes = () => {
        if (step) delete step.inFlight;
        if (plan.activeReservations) {
          delete plan.activeReservations[`${p.waveId}:${p.stepId}`];
          if (!Object.keys(plan.activeReservations).length) delete plan.activeReservations;
        }
      };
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
          clearStepRes();
          if (goal.status === "cancelled" && step.status !== "accepted" && step.status !== "failed") step.status = "paused";
        }
        if (goal.status === "cancelled" && plan.status !== "cancelled") { plan.status = "cancelled"; plan.updatedAt = now; }
        bumpEpochInMemory(doc); return outKind;
      }
      const stillBackupFrozen = Boolean(plan.backupFrozen || (goal as FreezableGoalRecord).backupFrozen || isPlanBackupFrozen(doc, plan, memDoc.unverifiedReplica, goal));
      if (verified.status === "not_applied") {
        if (led) { led.status = "not_applied"; delete led.dispatchPhase; led.updatedAt = now; }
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
      if (verified.status === "applied") {
        const sum = redactContinuitySummary(verified.summary ?? `崩溃对账确认外部写入 ${p.externalEffectKey} 已生效`, 300);
        if (led) { Object.assign(led, { status: "applied" as const, verifiedSummary: sum, verifiedAssetId: verified.assetId, updatedAt: now }); delete led.dispatchPhase; }
        if (!step || !wave) { bumpEpochInMemory(doc); return "applied" as const; }
        const srcLive = options.isSourceLive ? Boolean(await options.isSourceLive(step.activeSource)) : true;
        const liveAuth = await inspectLiveGoalAndSourceAuthInTx(tx, goal, { plan, waveId: wave.id, step, activeSource: step.activeSource, isSourceLive: () => srcLive });
        const staleOrRevoked = goal.generation !== p.reservedGeneration || Boolean(p.reservedAuthEpoch && goal.authEpoch !== p.reservedAuthEpoch)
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
        const liveVerifier = !options.isEvidenceReadable && options.assistantLedger && options.uploads
          ? await buildHubWaveEvidenceVerifier({
              harness, assistantLedger: options.assistantLedger, uploads: options.uploads, goalId: p.goalId, waveId: p.waveId, stepId: p.stepId,
              conversationId: goal.conversationId, activeSource: step.activeSource, isSourceLive: () => srcLive,
              candidateIds: [...(verified.assetId ? [verified.assetId] : []), ...(verified.criteria ?? []).flatMap((c) => c.evidenceIds ?? []), ...(step.evidenceIds ?? []), ...(step.assetIds ?? []), ...(boundTid ? [`ticket:${boundTid}`, boundTid] : [])],
              redact: options.redact ?? ((s) => s), liveDocs: { st: stateDoc, asst: asstDoc, cont: continuityDoc, conv: doc, handoff: handoffDoc, personal: personalDoc }, ctx,
            })
          : undefined;
        const isEvRead = options.isEvidenceReadable ?? liveVerifier?.isEvidenceReadable;
        const readEvTxt = options.readEvidenceText ?? liveVerifier?.readEvidenceText;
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
          isEvidenceReadable: isEvRead, readEvidenceText: readEvTxt, evidenceTextById: liveVerifier?.evidenceTextById, evidenceTexts: liveVerifier?.evidenceTexts, now,
        });
        const forgotten = forgottenForScope(personalDoc, goal.projectId ?? null);
        const scanTexts = [sum, verified.deliverable, ...(verified.assetId ? [readEvTxt?.(verified.assetId)] : []), ...(liveVerifier?.evidenceTexts ?? [])];
        if (forgotten.length && scanTexts.some((t) => Boolean(t && findMatchingForgottenTerm(t, forgotten)))) {
          const gap = "启动对账发现证据包含用户已遗忘/撤销的内容，拒绝自动签发验收。";
          receipt.verdict = "unverifiable"; receipt.summary = gap;
        }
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

export function containsExactGoalId(text: string, goalId: string): boolean {
  const clean = text.trim(), id = goalId.trim();
  return Boolean(clean && id && new RegExp(`(?<![A-Za-z0-9_-])${escRe(id)}(?![A-Za-z0-9_-])`, "u").test(clean));
}

function containsPhraseTokenBounded(haystack: string, phrase: string): boolean {
  const p = phrase.trim();
  if (!p) return false;
  const pre = /^[A-Za-z0-9_-]/.test(p) ? "(?<![A-Za-z0-9_-])" : "";
  const suf = /[A-Za-z0-9_-]$/.test(p) ? "(?![A-Za-z0-9_-])" : "";
  return new RegExp(`${pre}${escRe(p)}${suf}`, "u").test(haystack);
}

export const isBatchReconfirmAllGoalsIntent = (text: string): boolean => {
  const clean = text.trim();
  if (!clean || SINGLE_ONLY_MODIFIER_RE.test(clean)) return false;
  return /(?:(?:恢复|解冻|重启|重新确认|继续执行)\s*(?:全部|所有|全量|各项)\s*(?:冻结|历史|恢复)?(?:的)?\s*(?:目标|任务|计划)|(?:全部|所有)\s*(?:冻结)?(?:目标|任务)\s*(?:都|均|全部)?\s*(?:恢复|解冻|继续执行)|\b(?:resume|unfreeze|reconfirm)\s+all\s+(?:frozen\s+|restored\s+)?(?:goals|tasks)\b)/iu.test(clean);
};

export function doesTextMatchGoalTarget(text: string, goal: Readonly<GoalRecord>, peers: readonly Readonly<GoalRecord>[] = []): boolean {
  const clean = text.trim();
  if (!clean) return false;
  if (containsExactGoalId(clean, goal.id)) return true;
  const otherPeers = peers.filter((p) => p.id !== goal.id);
  if (otherPeers.some((o) => containsExactGoalId(clean, o.id))) return false;
  const dist = goal.assistantDistillation.trim(), words = goal.userWords.trim();
  const shadowedByLongerPeer = (cand: string) => otherPeers.some((o) =>
    [o.assistantDistillation.trim(), o.userWords.trim()].some((op) => op.length > cand.length && op.includes(cand) && containsPhraseTokenBounded(clean, op)));
  if (dist.length >= 2 && containsPhraseTokenBounded(clean, dist) && !shadowedByLongerPeer(dist)) return true;
  if (words.length >= 2 && containsPhraseTokenBounded(clean, words) && !shadowedByLongerPeer(words)) return true;
  const otherText = otherPeers.map((p) => `${p.assistantDistillation}\n${p.userWords}`).join("\n");
  return `${dist} ${words}`.split(/[\s,，。；;：:、/()（）「」【】[\]\-]+/u).map((t) => t.trim()).filter((t) => t.length >= 4)
    .some((t) => containsPhraseTokenBounded(clean, t) && !otherText.includes(t));
}

export function hasExplicitGoalReconfirmIntent(text: string, goalId?: string, goal?: Readonly<GoalRecord>): boolean {
  const clean = text.trim();
  if (!clean || REJECT_CONFIRM_RE.test(clean) || NEGATED_INTENT_RE.test(clean) || INTERROGATIVE_RE.test(clean) || GOAL_RECONFIRM_JOKE_RE.test(clean)) return false;
  if (goalId && containsExactGoalId(clean, goalId) && (REL_ADOPTION_APPROVE_RE.test(clean) || GOAL_RECONFIRM_ACTION_RE.test(clean))) return true;
  return GOAL_RECONFIRM_ACTION_RE.test(clean) && (GOAL_RECONFIRM_NOUN_RE.test(clean) || Boolean(goal && doesTextMatchGoalTarget(clean, goal)));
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
  tx: Tx, input: { wakeKey: string; confirmedByEntryId: number; now?: number },
): Promise<{ unfreezedWakeKeys: string[] }> {
  const verifiedEntry = await verifyForegroundUserEntryInTx(tx, undefined, input.confirmedByEntryId, "重确认恢复旧备份后的待派发唤醒");
  const needle = input.wakeKey.trim();
  if (!needle) throw new KuloHttpError(400, "invalid_wake_key", "wakeKey 不能为空。");
  if (!hasExplicitGoalReconfirmIntent(verifiedEntry.text, needle)) throw scheduleAuthorityDenied("用户消息未包含明确的恢复或解冻待派发唤醒意图。");
  const explicitIds = extractExplicitWorkTargetIds(verifiedEntry.text);
  if (explicitIds.length > 0 && !explicitIds.some((id) => id.toLowerCase() === needle.toLowerCase() || needle.toLowerCase().startsWith(`${id.toLowerCase()}:`))) {
    throw new KuloHttpError(403, "confirm_target_mismatch", `用户确认消息指定了其他目标（${explicitIds.join(", ")}），与待解冻唤醒 '${needle}' 不匹配。`);
  }
  const [{ doc, continuityDoc }, handoffDoc] = await Promise.all([loadConvergenceDocsInTx(tx), tx.doc(WorkHandoffDoc)]);
  ensureWorkHandoffState(handoffDoc);
  const minAfterEid = doc.frozenAfterEntryIdByConv?.[String(verifiedEntry.conversationId)] ?? 0;
  if (input.confirmedByEntryId <= minAfterEid) throw scheduleAuthorityDenied("唤醒恢复重确认必须使用备份冻结之后的新前台用户确认消息。");
  const eidKey = String(input.confirmedByEntryId), priorWakeOrGoal = doc.consumedConfirmEntryIds?.[eidKey];
  if (priorWakeOrGoal && priorWakeOrGoal !== `wake:${needle}`) {
    throw scheduleAuthorityDenied("单条确认消息仅限一次性绑定消费，禁止复用同一条消息解冻其他唤醒或目标。");
  }
  const unfreezedWakeKeys: string[] = [];
  handoffDoc.pendingWakes ??= {};
  for (const [wk, fw] of Object.entries(doc.frozenPendingWakes ?? {})) {
    if (wk !== needle && fw.key !== needle && fw.targetKey !== needle) continue;
    const rest = clone(fw) as FreezableWake; rest.status = "pending"; delete rest.dispatchLeaseId; delete rest.dispatchClaimedAt;
    setWakeBackupFrozenFlag(rest, false);
    handoffDoc.pendingWakes[wk] = rest; delete doc.frozenPendingWakes![wk]; unfreezedWakeKeys.push(wk);
  }
  for (const [wk, lw] of Object.entries(handoffDoc.pendingWakes)) {
    if (lw && (wk === needle || lw.key === needle || lw.targetKey === needle) && (lw as FreezableWake).backupFrozen) {
      setWakeBackupFrozenFlag(lw as FreezableWake, false);
      if (!unfreezedWakeKeys.includes(wk)) unfreezedWakeKeys.push(wk);
    }
  }
  if (!unfreezedWakeKeys.length) throw new KuloHttpError(404, "frozen_wake_not_found", "未找到匹配的备份冻结待派发唤醒。");
  doc.consumedConfirmEntryIds ??= {}; doc.consumedConfirmEntryIds[eidKey] = `wake:${needle}`;
  if (doc.frozenPendingWakes && !Object.keys(doc.frozenPendingWakes).length) delete doc.frozenPendingWakes;
  handoffDoc.grantRevisionSeq = (handoffDoc.grantRevisionSeq ?? 0) + 1;
  clearGlobalBackupFreezeIfNoGoalsFrozen(doc, continuityDoc);
  continuityDoc.revision += 1; bumpEpochInMemory(doc);
  return { unfreezedWakeKeys };
}

export async function cancelFrozenPendingWakeInTx(
  tx: Tx, input: { wakeKey: string; now?: number },
): Promise<{ cancelledWakeKeys: string[] }> {
  const [{ doc, continuityDoc }, handoffDoc] = await Promise.all([loadConvergenceDocsInTx(tx), tx.doc(WorkHandoffDoc)]);
  ensureWorkHandoffState(handoffDoc);
  const cancelledWakeKeys: string[] = [], needle = input.wakeKey.trim();
  for (const [wk, fw] of Object.entries(doc.frozenPendingWakes ?? {})) {
    if (wk === needle || fw.key === needle || fw.targetKey === needle) {
      delete doc.frozenPendingWakes![wk]; delete handoffDoc.pendingWakes?.[wk]; cancelledWakeKeys.push(wk);
    }
  }
  for (const [wk, lw] of Object.entries(handoffDoc.pendingWakes ?? {})) {
    if (lw && (lw as FreezableWake).backupFrozen && (wk === needle || lw.key === needle || lw.targetKey === needle)) {
      delete handoffDoc.pendingWakes![wk]; if (!cancelledWakeKeys.includes(wk)) cancelledWakeKeys.push(wk);
    }
  }
  if (doc.frozenPendingWakes && !Object.keys(doc.frozenPendingWakes).length) delete doc.frozenPendingWakes;
  if (cancelledWakeKeys.length) {
    handoffDoc.grantRevisionSeq = (handoffDoc.grantRevisionSeq ?? 0) + 1;
    clearGlobalBackupFreezeIfNoGoalsFrozen(doc, continuityDoc);
    continuityDoc.revision += 1; bumpEpochInMemory(doc);
  }
  return { cancelledWakeKeys };
}

export function buildUnifiedMarkdownDiff(previous: string, next: string, fileLabel = "relationship.md"): string {
  const oldLines = previous.replace(/\r\n?/g, "\n").split("\n"), newLines = next.replace(/\r\n?/g, "\n").split("\n");
  const out = [`--- a/${fileLabel}`, `+++ b/${fileLabel}`, `@@ -1,${oldLines.length} +1,${newLines.length} @@`], oldSet = new Set(oldLines), newSet = new Set(newLines);
  for (const l of oldLines) if (!newSet.has(l)) out.push(`-${l}`);
  for (const l of newLines) out.push(oldSet.has(l) ? ` ${l}` : `+${l}`);
  return out.join("\n");
}

function extractDistinctiveProposalPhrases(p: Readonly<RelationshipEvolutionProposal>): string[] {
  const rawLines = [p.summary.trim(), ...p.unifiedDiff.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).map((l) => l.replace(/^\+\s*(?:-\s*)?/, "").trim())];
  const phrases: string[] = [];
  for (const line of rawLines) for (const seg of line.split(/[，,。；;：:\n\r]+/u)) {
    const trimmed = seg.trim(), core = trimmed.replace(REL_GENERIC_STOPWORDS_RE, "").replace(/[^\p{L}\p{N}]+/gu, "");
    if (trimmed.length >= 4 && core.length >= 3) phrases.push(trimmed);
  }
  return [...new Set(phrases)];
}

export function hasExplicitRelationshipApprovalIntent(
  text: string, proposalId?: string, confirmToken?: string, proposal?: Readonly<RelationshipEvolutionProposal>,
): boolean {
  const clean = text.trim();
  if (!clean || REJECT_CONFIRM_RE.test(clean) || NEGATED_INTENT_RE.test(clean) || INTERROGATIVE_RE.test(clean) || REL_RECEIPT_OR_DEFER_RE.test(clean) || !REL_ADOPTION_APPROVE_RE.test(clean)) return false;
  if ((proposalId && containsExactGoalId(clean, proposalId)) || (confirmToken && containsExactGoalId(clean, confirmToken))) return true;
  if (REL_NON_PROPOSAL_ARTIFACT_RE.test(clean) && !clean.toLowerCase().includes("relationship.md")) return false;
  return REL_EXPLICIT_TARGET_RE.test(clean) || Boolean(proposal && extractDistinctiveProposalPhrases(proposal).some((ph) => clean.includes(ph)));
}

function assertRelationshipProposalTargetMatches(
  text: string, prop: Readonly<RelationshipEvolutionProposal>, all: Readonly<Record<string, RelationshipEvolutionProposal>>,
): void {
  const clean = text.trim();
  const mismatch = () => new KuloHttpError(403, "proposal_target_mismatch", "用户消息明确指向的演进提案目标与当前提交确认的 proposalId 不匹配，拒绝串单写入。");
  for (const m of clean.matchAll(/\brelprop[-_][A-Za-z0-9_-]+/gu)) if (m[0] !== prop.id) throw mismatch();
  for (const m of clean.matchAll(/\breltok[-_][A-Za-z0-9_-]+/gu)) if (m[0] !== prop.confirmToken) throw mismatch();
  const convProps = Object.values(all).filter((p) => p.conversationId === prop.conversationId).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  const pendingProps = convProps.filter((p) => p.status === "pending_confirmation" || p.status === "applying");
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
  const propPhrases = extractDistinctiveProposalPhrases(prop);
  const hitsProp = containsExactGoalId(clean, prop.id) || Boolean(prop.confirmToken && containsExactGoalId(clean, prop.confirmToken))
    || matchedByDesignator || propPhrases.some((ph) => clean.includes(ph));
  for (const other of convProps) {
    if (other.id === prop.id) continue;
    if (containsExactGoalId(clean, other.id) || (other.confirmToken && containsExactGoalId(clean, other.confirmToken))) throw mismatch();
    if (extractDistinctiveProposalPhrases(other).some((ph) => !propPhrases.includes(ph) && clean.includes(ph)) && !hitsProp) throw mismatch();
  }
  if (pendingProps.length > 1 && !hitsProp) throw mismatch();
  if (!hitsProp && !REL_EXPLICIT_TARGET_RE.test(clean)) throw scheduleAuthorityDenied("用户消息未明确引用该协作关系演进提案或具体约定内容，拒绝写入 relationship.md。");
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
    const verified = await verifyForegroundUserEntryInTx(tx, input.conversationId, input.confirmedByEntryId, "确认应用 relationship.md 演进提案");
    const [doc, personalDoc] = await Promise.all([tx.doc(GoalConvergenceDoc), tx.doc(PersonalityDoc)]);
    ensureGoalConvergenceState(doc);
    const prop = doc.relationshipProposals[input.proposalId]
      ?? (input.confirmToken?.trim() ? Object.values(doc.relationshipProposals).find((p) => p.confirmToken === input.confirmToken!.trim()) : undefined);
    if (!prop || (input.proposalId && prop.id !== input.proposalId)) throw new KuloHttpError(404, "relationship_proposal_not_found", "演进提案不存在。");
    if ((prop.status !== "pending_confirmation" && prop.status !== "applying") || !prop.confirmToken) {
      throw new KuloHttpError(409, "relationship_proposal_settled", "该演进提案已处理或一次性确认凭据已消费，不可重复应用。");
    }
    if (prop.conversationId !== input.conversationId) throw scheduleAuthorityDenied("禁止跨会话确认协作关系演进提案。");
    if (input.confirmedByEntryId <= (prop.minConfirmEntryId ?? prop.proposedByEntryId ?? 0)) throw scheduleAuthorityDenied("协作关系演进提案必须由提案展示之后的新一轮前台用户消息确认，严禁同回合自提自批。");
    if (!hasExplicitRelationshipApprovalIntent(verified.text, prop.id, prop.confirmToken, prop)) throw scheduleAuthorityDenied("用户消息未包含明确的协作关系修改批准意图，拒绝改写 relationship.md。");
    const prevConsumedFor = doc.consumedRelationshipConfirmEntries?.[String(input.confirmedByEntryId)];
    if (prevConsumedFor && prevConsumedFor !== prop.id) throw scheduleAuthorityDenied("单条确认消息仅能绑定消费一项协作关系演进提案，禁止复用同一消息批量应用其他提案。");
    if (!input.confirmToken?.trim() || !input.expectedPayloadHash?.trim()) throw new KuloHttpError(403, "relationship_confirm_credentials_required", "确认应用协作关系演进提案必须提供非空的一次性 confirmToken 与 expectedPayloadHash。");
    const recomputedDiff = buildUnifiedMarkdownDiff(prop.baseContent, prop.proposedContent);
    if (recomputedDiff !== prop.unifiedDiff || sha256Hex(recomputedDiff) !== prop.payloadHash || input.expectedPayloadHash.trim() !== prop.payloadHash || input.confirmToken.trim() !== prop.confirmToken) {
      throw new KuloHttpError(409, "relationship_proposal_tampered", "提案内容、确认凭据或版本摘要已被篡改，拒绝写入 relationship.md。");
    }
    if (findMatchingForgottenTerm(prop.proposedContent, forgottenForScope(personalDoc, null, "relationship"))) throw new KuloHttpError(409, "forgotten_term_conflict", "提案包含用户已撤销遗忘的词条，拒绝写入 relationship.md。");
    const targetSha = prop.targetSha256 ?? sha256Hex(prop.proposedContent);
    const expSha = prop.expectedRelationshipSha256 !== undefined ? prop.expectedRelationshipSha256 : prop.expectedSha256;
    // Recover an in-flight `applying` proposal BEFORE running `pending_confirmation` multi-proposal target disambiguation (P3-06 #3)!
    if (prop.status === "applying" && (prop.applyingByEntryId === input.confirmedByEntryId || prop.confirmedByEntryId === input.confirmedByEntryId)) {
      if (liveDisk.exists && liveDisk.version.sha256 === targetSha) {
        delete prop.confirmToken; delete prop.applyingByEntryId;
        doc.consumedRelationshipConfirmEntries ??= {}; doc.consumedRelationshipConfirmEntries[String(input.confirmedByEntryId)] = prop.id;
        Object.assign(prop, { status: "applied" as const, confirmedByEntryId: input.confirmedByEntryId, appliedAt: now, updatedAt: now });
        personalDoc.relationshipStatus.lastUpdatedAt = now;
        bumpEpochInMemory(doc);
        const recoveredSaved: IdentitySaved = prop.lastSavedReceipt ?? {
          file: "relationship.md", version: liveDisk.version, backupId: liveDisk.lastBackup?.backupId ?? null,
          unchanged: false, metadata: { operation: "save", summary: prop.summary, savedAt: new Date(now).toISOString(), restoredMissing: false },
        };
        return { recovered: true as const, proposal: clone(prop), saved: recoveredSaved };
      }
      if (liveDisk.version.sha256 !== expSha) throw new KuloHttpError(409, "relationship_version_conflict", "磁盘 relationship.md 当前内容已变化（SHA-256 不匹配），请基于最新版本重新生成提案。");
      prop.targetSha256 = targetSha; prop.updatedAt = now; bumpEpochInMemory(doc);
      return { recovered: false as const, proposal: clone(prop) };
    }
    assertRelationshipProposalTargetMatches(verified.text, prop, doc.relationshipProposals);
    if (liveDisk.version.sha256 !== expSha) throw new KuloHttpError(409, "relationship_version_conflict", "磁盘 relationship.md 当前内容已变化（SHA-256 不匹配），请基于最新版本重新生成提案。");
    Object.assign(prop, { status: "applying" as const, targetSha256: targetSha, renderedTargetContent: prop.proposedContent, applyingByEntryId: input.confirmedByEntryId, updatedAt: now });
    bumpEpochInMemory(doc);
    return { recovered: false as const, proposal: clone(prop) };
  }, ctx);
  if (stage1.recovered) {
    await syncContinuityHighwaterAfterCommit(harness, input.stateDir, now, ctx);
    return { proposal: stage1.proposal, saved: stage1.saved };
  }
  const locked = stage1.proposal;
  const expected: IdentityVersion = { directoryRevision: locked.directoryRevision, sha256: locked.expectedRelationshipSha256 ?? locked.expectedSha256 };
  const saved = await identityFiles.saveRelationship({ expected, content: locked.proposedContent, summary: locked.summary });
  const settled = await harness.commit(async (tx) => {
    const [doc, personalDoc] = await Promise.all([tx.doc(GoalConvergenceDoc), tx.doc(PersonalityDoc)]);
    ensureGoalConvergenceState(doc);
    const live = doc.relationshipProposals[locked.id]!;
    delete live.confirmToken; delete live.applyingByEntryId;
    doc.consumedRelationshipConfirmEntries ??= {};
    doc.consumedRelationshipConfirmEntries[String(input.confirmedByEntryId)] = live.id;
    Object.assign(live, { status: "applied" as const, confirmedByEntryId: input.confirmedByEntryId, lastSavedReceipt: saved, appliedAt: now, updatedAt: now });
    if (!saved.unchanged) personalDoc.relationshipStatus.lastUpdatedAt = now;
    bumpEpochInMemory(doc); return clone(live);
  }, ctx);
  await syncContinuityHighwaterAfterCommit(harness, input.stateDir, now, ctx);
  return { proposal: settled, saved };
}
