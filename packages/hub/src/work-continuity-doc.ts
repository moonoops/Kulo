import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import { defineDoc, type Harness, type JsonObject } from "@earendil-works/pi-durable";
import type { OngoingTaskAction } from "@kulo/protocol";
import type { AssistantDurableState } from "./assistant-state.js";
import { KuloHttpError } from "./core/errors.js";
import { compact, isRecord } from "./core/validation.js";
import { planError, reasonText } from "./ongoing-plan.js";
import { computeQuietHoursEndAfter, evaluateEffectiveQuietWindow, isWithinQuietHours } from "./quiet-window.js";
import {
  canControlScheduleTarget, computeWorkTargetAuthEpoch, evaluateCrossAgentWorkAuthority,
  resolveScheduleCallerFromState, scheduleAuthorityDenied,
  type CrossAgentWorkCaller, type ScheduleCaller, type WorkAuthorityGrant,
} from "./schedule-authority.js";
import { isActiveRootConversation, type KuloDurableState } from "./state.js";
import {
  assertCallerAuthorizedForReferencedTicketsInDocs, assertNotBackupRestoreFrozen, cleanContinuityRefs, cloneContinuity,
  CONTINUITY_BACKUP_RESTORE_PAUSE_REASON, continuityUid, evaluateClaimedCheckBackDispatchFailureInDocs, isCheckBackBackupFrozen,
  isCommitmentOwed, isGoalBackupFrozen, MAX_CHECKPOINTS_PER_GOAL, normalizeContinuityTicketId, pruneContinuityTerminalMap,
  purgePendingWakesForCheckBackInMap, reqContinuityText, resolveEffectiveGoalOwnerTopicInState,
  resolveValidContinuityTopic, validateGoalCheckpoint, verifySettledTicketAuthorityForCheckBackInDocs,
  type CheckBackClaimant, type CheckBackPendingExecution, type CheckBackRecord,
  type ClaimCheckBackResult, type CreateGoalInput, type DecisionBasisRecord, type GoalRecord,
  type GoalStatus, type RecordDecisionBasisInput, type RecordWorkCommitmentInput,
  type ScheduleCheckBackInput, type VerifyClaimedCheckBackResult, type WorkCommitmentRecord,
  type WorkContinuityDurableState,
} from "./work-continuity-helpers.js";

export { computeQuietHoursEndAfter, evaluateEffectiveQuietWindow, isWithinQuietHours };
export * from "./work-continuity-helpers.js";

export type PendingWakesMutableMap = Record<string, { key?: string; status?: string }>;

export const WorkContinuityDoc = defineDoc<WorkContinuityDurableState & JsonObject>({
  kind: "kulo.work_continuity", version: 1, scope: "session",
  initial: () => ({
    revision: 0, mutationEpoch: 0, checkBackSeq: 0, proactivePreferencesRevision: 0,
    goalGenerationHighWater: {}, goalGrantRevisionHighWater: {},
    goals: {}, decisionBases: {}, commitments: {}, checkBacks: {},
  }) as unknown as WorkContinuityDurableState & JsonObject,
  checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 16,
});

export function bumpContinuityMutationEpochInDoc(doc: WorkContinuityDurableState): number {
  doc.mutationEpoch = (typeof doc.mutationEpoch === "number" && Number.isFinite(doc.mutationEpoch) && doc.mutationEpoch >= 0 ? doc.mutationEpoch : 0) + 1;
  return doc.mutationEpoch;
}

export function ensureWorkContinuityState(doc: WorkContinuityDurableState): void {
  if (typeof doc.revision !== "number" || !Number.isFinite(doc.revision)) doc.revision = 0;
  if (typeof doc.mutationEpoch !== "number" || !Number.isFinite(doc.mutationEpoch) || doc.mutationEpoch < 0) doc.mutationEpoch = 0;
  if (!isRecord(doc.goals)) doc.goals = {};
  if (!isRecord(doc.decisionBases)) doc.decisionBases = {};
  if (!isRecord(doc.commitments)) doc.commitments = {};
  if (!isRecord(doc.checkBacks)) doc.checkBacks = {};
  if (!isRecord(doc.goalGenerationHighWater)) doc.goalGenerationHighWater = {};
  if (!isRecord(doc.goalGrantRevisionHighWater)) doc.goalGrantRevisionHighWater = {};
  for (const [gid, g] of Object.entries(doc.goals)) {
    if (typeof g?.generation === "number" && Number.isFinite(g.generation) && g.generation > (doc.goalGenerationHighWater[gid] ?? 0)) {
      doc.goalGenerationHighWater[gid] = g.generation;
    }
    if (typeof g?.lastGrantRevision === "number" && Number.isFinite(g.lastGrantRevision) && g.lastGrantRevision > (doc.goalGrantRevisionHighWater[gid] ?? 0)) {
      doc.goalGrantRevisionHighWater[gid] = g.lastGrantRevision;
    }
  }
  if (typeof doc.proactivePreferencesRevision !== "number" || !Number.isFinite(doc.proactivePreferencesRevision) || doc.proactivePreferencesRevision < 0) {
    doc.proactivePreferencesRevision = 0;
  }
  let maxGen = typeof doc.checkBackSeq === "number" && Number.isFinite(doc.checkBackSeq) && doc.checkBackSeq >= 0 ? doc.checkBackSeq : 0;
  for (const cb of Object.values(doc.checkBacks)) {
    if (typeof cb?.generation === "number" && Number.isFinite(cb.generation) && cb.generation > maxGen) maxGen = cb.generation;
  }
  doc.checkBackSeq = maxGen;
}

export function advanceCheckBackGenerationInDoc(doc: WorkContinuityDurableState, cb: CheckBackRecord): number {
  cb.generation += 1;
  doc.checkBackSeq = Math.max(doc.checkBackSeq ?? 0, cb.generation);
  return cb.generation;
}

export function bumpProactivePreferencesRevisionInDoc(doc: WorkContinuityDurableState, snapshotText?: string): number {
  ensureWorkContinuityState(doc);
  doc.proactivePreferencesRevision = (doc.proactivePreferencesRevision ?? 0) + 1;
  if (snapshotText !== undefined) {
    const clean = snapshotText.trim();
    if (clean) doc.proactivePreferencesSnapshot = clean.slice(0, 16_000);
    else delete doc.proactivePreferencesSnapshot;
  }
  doc.revision += 1;
  return doc.proactivePreferencesRevision;
}

export function assertGoalAuthorityCurrent(
  goal: Readonly<GoalRecord>,
  guard: { expectedGeneration?: number; expectedAuthEpoch?: string; actorId?: string },
): void {
  if (guard.expectedGeneration !== undefined && goal.generation !== guard.expectedGeneration) {
    throw scheduleAuthorityDenied("目标控制权代次已过期，旧代次在途推进已失效。");
  }
  if (guard.expectedAuthEpoch !== undefined && goal.authEpoch !== guard.expectedAuthEpoch) {
    throw scheduleAuthorityDenied("目标授权指纹（authEpoch）已失效，拒绝旧代次推进。");
  }
  if (guard.actorId !== undefined && goal.owner !== guard.actorId) {
    throw scheduleAuthorityDenied("当前执行方已不再持有该目标控制权（owner），拒绝在途推进。");
  }
}

export function findLinkedCommitmentsInDoc(
  doc: WorkContinuityDurableState, commitmentId: string | undefined, deliveryKeys: readonly (string | undefined)[],
): WorkCommitmentRecord[] {
  ensureWorkContinuityState(doc);
  const keySet = new Set(deliveryKeys.filter((k): k is string => Boolean(k)));
  const out = new Map<string, WorkCommitmentRecord>();
  if (commitmentId && doc.commitments[commitmentId]) out.set(commitmentId, doc.commitments[commitmentId]!);
  if (keySet.size) {
    for (const c of Object.values(doc.commitments)) if (c.deliveryRecordKey && keySet.has(c.deliveryRecordKey)) out.set(c.id, c);
  }
  return [...out.values()];
}

export function preserveCommitmentsOwedInDoc(doc: WorkContinuityDurableState, items: readonly WorkCommitmentRecord[], now: number): string[] {
  const ids: string[] = [];
  for (const c of items) {
    if (isCommitmentOwed(c)) {
      c.updatedAt = Math.max(c.updatedAt, now);
      ids.push(c.id);
    }
  }
  if (ids.length) doc.revision++;
  return ids;
}

export function resolveGoalInContinuityDoc(doc: WorkContinuityDurableState, keyOrId: string | undefined): GoalRecord | undefined {
  if (!keyOrId) return undefined;
  ensureWorkContinuityState(doc);
  return doc.goals[keyOrId] ?? (keyOrId.startsWith("goal:") ? doc.goals[keyOrId.slice(5)] : undefined);
}

const readGrantRevision = (g: Readonly<WorkAuthorityGrant> | undefined): number | undefined => {
  const raw = (g as { grantRevision?: unknown; revision?: unknown } | undefined)?.grantRevision
    ?? (g as { revision?: unknown } | undefined)?.revision;
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : undefined;
};

export function applyGoalAuthorityGrantInDoc(
  doc: WorkContinuityDurableState,
  grant: Readonly<WorkAuthorityGrant>,
  now = grant.updatedAt,
  opts?: { authoritativeGrant?: Readonly<WorkAuthorityGrant>; pendingWakes?: PendingWakesMutableMap },
): GoalRecord | null {
  ensureWorkContinuityState(doc);
  const goal = resolveGoalInContinuityDoc(doc, grant.targetKey);
  if (!goal) return null;
  const highGen = Math.max(goal.generation, doc.goalGenerationHighWater![goal.id] ?? 0);
  if (grant.generation < highGen) return null;
  if (grant.generation === goal.generation && grant.ownerId !== goal.owner) return null;
  const auth = opts?.authoritativeGrant;
  if (auth) {
    if (grant.generation < auth.generation) return null;
    const inRev = readGrantRevision(grant), authRev = readGrantRevision(auth);
    if (inRev !== undefined && authRev !== undefined && inRev < authRev) return null;
    if (grant.generation === auth.generation && (
      grant.ownerId !== auth.ownerId || grant.authEpoch !== auth.authEpoch || grant.updatedAt < auth.updatedAt
    )) return null;
  }
  const inRev = readGrantRevision(grant);
  const highRev = Math.max(goal.lastGrantRevision ?? 0, doc.goalGrantRevisionHighWater![goal.id] ?? 0);
  if (inRev !== undefined && inRev < highRev) return null;
  if (grant.generation === goal.generation && inRev === undefined && grant.updatedAt < (goal.lastGrantUpdatedAt ?? 0)) {
    return null;
  }
  const generationAdvanced = grant.generation > goal.generation || grant.ownerId !== goal.owner;
  goal.owner = grant.ownerId;
  goal.supervisors = [...grant.supervisors];
  goal.generation = grant.generation;
  goal.authEpoch = grant.authEpoch;
  goal.lastGrantUpdatedAt = Math.max(goal.lastGrantUpdatedAt ?? 0, grant.updatedAt);
  doc.goalGenerationHighWater![goal.id] = Math.max(doc.goalGenerationHighWater![goal.id] ?? 0, grant.generation);
  if (inRev !== undefined) {
    goal.lastGrantRevision = inRev;
    doc.goalGrantRevisionHighWater![goal.id] = Math.max(doc.goalGrantRevisionHighWater![goal.id] ?? 0, inRev);
  }
  goal.revision++;
  goal.updatedAt = now;
  for (const cb of Object.values(doc.checkBacks)) {
    if (cb.goalId !== goal.id || (cb.status !== "pending" && cb.status !== "paused" && cb.status !== "claimed")) continue;
    if (generationAdvanced) {
      cb.status = "cancelled";
      delete cb.pauseReason;
      delete cb.pausedUntil;
      delete cb.pendingExecution;
      cb.lastOutcome = "stale_goal_generation";
      advanceCheckBackGenerationInDoc(doc, cb);
      purgePendingWakesForCheckBackInMap(opts?.pendingWakes, cb.id);
      cb.revision++;
      cb.updatedAt = now;
    } else if (cb.goalAuthEpoch !== undefined) {
      cb.goalAuthEpoch = grant.authEpoch;
    }
  }
  doc.revision++; bumpContinuityMutationEpochInDoc(doc);
  return goal;
}

export function createGoalInDoc(
  doc: WorkContinuityDurableState, stateDoc: Readonly<KuloDurableState>, asstDoc: Readonly<AssistantDurableState>,
  input: CreateGoalInput,
  opts?: { grants?: Readonly<Record<string, WorkAuthorityGrant>>; caller?: Readonly<ScheduleCaller>; requireKnownTicket?: boolean },
): GoalRecord {
  ensureWorkContinuityState(doc);
  const now = input.now ?? Date.now(), id = input.id?.trim() || continuityUid("goal");
  if (Object.hasOwn(doc.goals, id) && doc.goals[id] !== undefined) {
    throw new KuloHttpError(409, "goal_already_exists", `目标 '${id}' 已存在，禁止同 ID 覆盖重建。`);
  }
  const topicId = reqContinuityText(input.topicId, "topicId", 128), owner = reqContinuityText(input.owner ?? "kulo", "owner", 128);
  const effectiveCaller: ScheduleCaller = opts?.caller ?? {
    ...resolveScheduleCallerFromState(stateDoc, { conversationId: input.conversationId, topicId, isAutomaticTurn: false }),
    callerId: owner, topicId, isWorker: false, isAutomaticTurn: false,
  };
  const checkedTickets = assertCallerAuthorizedForReferencedTicketsInDocs({
    stateDoc, asstDoc, grants: opts?.grants, caller: effectiveCaller,
    fields: {
      ticketId: input.ticketId, monitoringSignal: input.monitoringSignal,
      deliveryTarget: input.deliveryTarget, stopCondition: input.stopCondition,
    },
    requireKnownTicket: Boolean(opts?.requireKnownTicket),
  });
  const generation = Math.max(doc.goalGenerationHighWater![id] ?? 0, 0) + 1;
  doc.goalGenerationHighWater![id] = generation;
  const supervisors = cleanContinuityRefs(input.supervisors);
  const checkpoints = (input.checkpoints ?? []).map((cp) => validateGoalCheckpoint({ ...cp, at: cp.at ?? now })).slice(-MAX_CHECKPOINTS_PER_GOAL);
  const authEpoch = input.authEpoch?.trim() || computeWorkTargetAuthEpoch(stateDoc, asstDoc, {
    targetKey: `goal:${id}`, topicId, projectId: input.projectId, ownerId: owner, supervisors, generation,
  });
  const ticketRunEpoch = input.ticketRunEpoch ?? checkedTickets.primaryTicketRunEpoch;
  const record = compact({
    id, topicId, conversationId: input.conversationId, ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
    ticketId: checkedTickets.primaryTicketId, ticketRunEpoch,
    userWords: reqContinuityText(input.userWords, "userWords", 4_000), assistantDistillation: reqContinuityText(input.assistantDistillation, "assistantDistillation", 2_000),
    owner, supervisors,
    acceptanceCriteria: (input.acceptanceCriteria ?? []).map((c) => ({
      id: reqContinuityText(c.id, "criterion.id", 128), description: reqContinuityText(c.description, "criterion.description", 500), required: Boolean(c.required),
    })),
    stopCondition: reqContinuityText(input.stopCondition, "stopCondition", 500), deliveryTarget: reqContinuityText(input.deliveryTarget, "deliveryTarget", 256),
    monitoringSignal: input.monitoringSignal?.trim() || undefined, researchOutputFingerprint: input.researchOutputFingerprint?.trim() || undefined,
    checkpoints, status: (input.status ?? "active") as GoalStatus, revision: 1, generation, authEpoch, consecutiveNoProgress: 0, createdAt: now, updatedAt: now,
  });
  doc.goals[id] = record; doc.revision++; bumpContinuityMutationEpochInDoc(doc);
  pruneContinuityTerminalMap(doc.goals, (g) => g.status === "completed" || g.status === "cancelled");
  return cloneContinuity(record);
}

export function appendGoalCheckpointInDoc(
  doc: WorkContinuityDurableState,
  input: { goalId: string; id?: string; summary: string; assetId?: string; madeProgress?: boolean; researchOutputFingerprint?: string; status?: GoalStatus; expectedGeneration?: number; expectedAuthEpoch?: string; actorId?: string; now?: number },
): GoalRecord {
  ensureWorkContinuityState(doc);
  const goal = doc.goals[input.goalId];
  if (!goal) throw new KuloHttpError(404, "goal_not_found", "目标记录不存在。");
  assertGoalAuthorityCurrent(goal, input);
  const now = input.now ?? Date.now();
  goal.checkpoints = [...goal.checkpoints, validateGoalCheckpoint({ id: input.id, summary: input.summary, assetId: input.assetId, at: now })].slice(-MAX_CHECKPOINTS_PER_GOAL);
  goal.consecutiveNoProgress = input.madeProgress === false ? goal.consecutiveNoProgress + 1 : 0;
  if (input.researchOutputFingerprint !== undefined) goal.researchOutputFingerprint = input.researchOutputFingerprint.trim() || undefined;
  if (input.status) goal.status = input.status;
  goal.revision++; goal.updatedAt = now; doc.revision++; bumpContinuityMutationEpochInDoc(doc);
  return cloneContinuity(goal);
}

export function updateGoalStatusInDoc(
  doc: WorkContinuityDurableState,
  input: { goalId: string; status: GoalStatus; bumpGeneration?: boolean; authEpoch?: string; expectedGeneration?: number; expectedAuthEpoch?: string; actorId?: string; now?: number; pendingWakes?: PendingWakesMutableMap },
): GoalRecord {
  ensureWorkContinuityState(doc);
  const goal = doc.goals[input.goalId];
  if (!goal) throw new KuloHttpError(404, "goal_not_found", "目标记录不存在。");
  assertGoalAuthorityCurrent(goal, input);
  const now = input.now ?? Date.now();
  goal.status = input.status; goal.revision++;
  const genAdvanced = Boolean(input.bumpGeneration || input.status === "cancelled");
  if (genAdvanced) {
    goal.generation = Math.max(goal.generation, doc.goalGenerationHighWater![goal.id] ?? 0) + 1;
    doc.goalGenerationHighWater![goal.id] = goal.generation;
  }
  if (input.authEpoch) goal.authEpoch = input.authEpoch;
  if (genAdvanced) {
    for (const cb of Object.values(doc.checkBacks)) if (cb.goalId === goal.id && (cb.status === "pending" || cb.status === "paused" || cb.status === "claimed")) {
      cb.status = "cancelled"; delete cb.pauseReason; delete cb.pausedUntil; delete cb.pendingExecution;
      if (input.status !== "cancelled") cb.lastOutcome = "stale_goal_generation";
      advanceCheckBackGenerationInDoc(doc, cb);
      purgePendingWakesForCheckBackInMap(input.pendingWakes, cb.id);
      cb.revision++; cb.updatedAt = now;
    }
  }
  goal.updatedAt = now; doc.revision++; bumpContinuityMutationEpochInDoc(doc);
  return cloneContinuity(goal);
}

export function recordDecisionBasisInDoc(doc: WorkContinuityDurableState, input: RecordDecisionBasisInput): DecisionBasisRecord {
  ensureWorkContinuityState(doc);
  const now = input.now ?? Date.now(), id = input.id?.trim() || continuityUid("basis");
  const watermarks = input.sourceWatermarks ? Object.fromEntries(Object.entries(input.sourceWatermarks).filter(([, v]) => typeof v === "string" && v.length > 0)) : undefined;
  const record: DecisionBasisRecord = compact({
    id, goalId: input.goalId?.trim() || undefined, topicId: reqContinuityText(input.topicId, "topicId", 128),
    conversationId: input.conversationId, claim: reqContinuityText(input.claim, "claim", 2_000),
    assumptions: cleanContinuityRefs(input.assumptions), evidenceRefs: cleanContinuityRefs(input.evidenceRefs),
    sourceWatermarks: watermarks && Object.keys(watermarks).length ? watermarks : undefined,
    status: input.status ?? "active", revisedBy: input.revisedBy?.trim() || undefined, createdAt: now, updatedAt: now,
  });
  doc.decisionBases[id] = record; doc.revision++;
  pruneContinuityTerminalMap(doc.decisionBases, (b) => b.status === "revised");
  return cloneContinuity(record);
}

export function reviewDecisionBasisInDoc(
  doc: WorkContinuityDurableState,
  input: { id: string; status: "challenged" | "revised"; revisedBy?: string; replacement?: Omit<RecordDecisionBasisInput, "topicId" | "conversationId" | "goalId">; now?: number },
): { previous: DecisionBasisRecord; replacement?: DecisionBasisRecord } {
  ensureWorkContinuityState(doc);
  const cur = doc.decisionBases[input.id];
  if (!cur) throw new KuloHttpError(404, "decision_basis_not_found", "决定依据不存在。");
  const now = input.now ?? Date.now();
  const replacement = input.status === "revised" && input.replacement
    ? recordDecisionBasisInDoc(doc, { ...input.replacement, goalId: cur.goalId, topicId: cur.topicId, conversationId: cur.conversationId, now }) : undefined;
  cur.status = input.status;
  if (replacement?.id || input.revisedBy?.trim()) cur.revisedBy = replacement?.id ?? input.revisedBy!.trim();
  cur.updatedAt = now; doc.revision++;
  return compact({ previous: cloneContinuity(cur), replacement });
}

export function recordWorkCommitmentInDoc(doc: WorkContinuityDurableState, input: RecordWorkCommitmentInput): WorkCommitmentRecord {
  ensureWorkContinuityState(doc);
  const evidenceRefs = cleanContinuityRefs(input.evidenceRefs);
  if (input.epistemic === "inferred" && (!evidenceRefs.length || typeof input.recordedAt !== "number" || !Number.isFinite(input.recordedAt) || input.recordedAt <= 0)) {
    throw new KuloHttpError(400, "invalid_inferred_commitment", "推断承诺（inferred）必须携带非空 evidenceRefs 与有效的 recordedAt。");
  }
  const now = input.now ?? Date.now(), id = input.id?.trim() || continuityUid("commit");
  const recordedAt = typeof input.recordedAt === "number" && Number.isFinite(input.recordedAt) && input.recordedAt > 0 ? input.recordedAt : now;
  const record: WorkCommitmentRecord = compact({
    id, goalId: input.goalId?.trim() || undefined, topicId: reqContinuityText(input.topicId, "topicId", 128),
    conversationId: input.conversationId, ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
    actor: input.actor, summary: reqContinuityText(input.summary, "summary", 1_000), epistemic: input.epistemic,
    evidenceRefs, recordedAt, baselineEntryId: input.baselineEntryId, dueAt: input.dueAt,
    status: input.status ?? "owed", deliveryRecordKey: input.deliveryRecordKey?.trim() || undefined, updatedAt: now,
  });
  doc.commitments[id] = record; doc.revision++;
  pruneContinuityTerminalMap(doc.commitments, (c) => c.status === "fulfilled" || c.status === "cancelled");
  return cloneContinuity(record);
}

export function scheduleCheckBackInDoc(
  doc: WorkContinuityDurableState,
  input: ScheduleCheckBackInput,
  opts?: {
    stateDoc?: Readonly<KuloDurableState>;
    asstDoc?: Readonly<AssistantDurableState>;
    grants?: Readonly<Record<string, WorkAuthorityGrant>>;
    caller?: Readonly<ScheduleCaller>;
    requireKnownTicket?: boolean;
  },
): CheckBackRecord {
  ensureWorkContinuityState(doc);
  const now = input.now ?? Date.now(), id = input.id?.trim() || continuityUid("cb");
  if (Object.hasOwn(doc.checkBacks, id) && doc.checkBacks[id] !== undefined) {
    throw new KuloHttpError(409, "check_back_already_exists", `单次复查 '${id}' 已存在，禁止同 ID 覆盖；改期请使用 reschedule。`);
  }
  if (typeof input.dueAt !== "number" || !Number.isFinite(input.dueAt) || input.dueAt <= 0) throw planError("请选择有效的复查时间。");
  const goalId = reqContinuityText(input.goalId, "goalId", 128), parentGoal = doc.goals[goalId];
  if (parentGoal) assertNotBackupRestoreFrozen(isGoalBackupFrozen(doc, parentGoal));
  else if (doc.backupRestoreFrozen) assertNotBackupRestoreFrozen(isGoalBackupFrozen(doc, undefined));
  const rawTopicId = reqContinuityText(input.topicId, "topicId", 128);
  const ownerTarget = parentGoal && opts?.stateDoc
    ? resolveEffectiveGoalOwnerTopicInState(opts.stateDoc, parentGoal, opts.grants)
    : undefined;
  const rerouteToCurrentOwner = Boolean(
    parentGoal && ownerTarget && ownerTarget.topicId !== rawTopicId && (
      (ownerTarget.ownerId !== "kulo" && rawTopicId === "root")
      || (rawTopicId === parentGoal.topicId && ownerTarget.topicId !== parentGoal.topicId)
    ),
  );
  const topicId = rerouteToCurrentOwner && ownerTarget ? ownerTarget.topicId : rawTopicId;
  const conversationId = rerouteToCurrentOwner && ownerTarget ? ownerTarget.conversationId : input.conversationId;
  const rawDeliveryTarget = reqContinuityText(input.deliveryTarget, "deliveryTarget", 256);
  const deliveryTarget = rerouteToCurrentOwner && rawDeliveryTarget === rawTopicId ? topicId : rawDeliveryTarget;
  const normTicketId = normalizeContinuityTicketId(input.ticketId);
  const normGoalTid = normalizeContinuityTicketId(parentGoal?.ticketId);
  const sameAsGoalTicket = Boolean(normGoalTid && (!normTicketId || normTicketId === normGoalTid));
  if (sameAsGoalTicket && input.ticketRunEpoch !== undefined && parentGoal?.ticketRunEpoch !== undefined
      && input.ticketRunEpoch !== parentGoal.ticketRunEpoch) {
    throw new KuloHttpError(409, "stale_ticket_epoch", "子复查任务不得改绑或绕过父目标冻结的工单执行代次（ticketRunEpoch）。");
  }
  let ticketRunEpoch = input.ticketRunEpoch;
  if (opts?.stateDoc) {
    const ownerId = ownerTarget?.ownerId ?? parentGoal?.owner ?? "kulo";
    const effectiveCaller: ScheduleCaller = opts.caller ?? {
      ...resolveScheduleCallerFromState(opts.stateDoc, { conversationId, topicId, isAutomaticTurn: false }),
      callerId: ownerId, topicId, isWorker: false, isAutomaticTurn: false,
    };
    const combinedSignal = [
      normTicketId && normGoalTid && normTicketId !== normGoalTid ? `ticket:${normGoalTid}` : "",
      parentGoal?.monitoringSignal ?? "",
    ].filter(Boolean).join(" ") || undefined;
    const checked = assertCallerAuthorizedForReferencedTicketsInDocs({
      stateDoc: opts.stateDoc, asstDoc: opts.asstDoc, grants: opts.grants, caller: effectiveCaller,
      fields: {
        ticketId: normTicketId ?? parentGoal?.ticketId,
        monitoringSignal: combinedSignal,
        deliveryTarget,
        stopCondition: input.stopCondition,
      },
      requireKnownTicket: Boolean(opts.requireKnownTicket),
    });
    if (ticketRunEpoch === undefined) {
      if (sameAsGoalTicket && parentGoal?.ticketRunEpoch !== undefined) {
        ticketRunEpoch = parentGoal.ticketRunEpoch;
      } else if (normTicketId) {
        ticketRunEpoch = opts.stateDoc.tickets?.[normTicketId]?.runEpoch;
      } else if (checked.primaryTicketRunEpoch !== undefined) {
        ticketRunEpoch = checked.primaryTicketRunEpoch;
      }
    }
  } else if (ticketRunEpoch === undefined && sameAsGoalTicket) {
    ticketRunEpoch = parentGoal?.ticketRunEpoch;
  }
  const generation = (doc.checkBackSeq ?? 0) + 1;
  doc.checkBackSeq = generation;
  const record: CheckBackRecord = compact({
    id, goalId, ticketId: normTicketId, ticketRunEpoch, topicId,
    conversationId, title: reqContinuityText(input.title, "title", 200),
    revision: 1, generation,
    goalGeneration: parentGoal?.generation, goalAuthEpoch: parentGoal?.authEpoch,
    dueAt: input.dueAt, stopCondition: reqContinuityText(input.stopCondition, "stopCondition", 500),
    deliveryTarget, status: "pending" as const, createdAt: now, updatedAt: now,
  });
  doc.checkBacks[id] = record; doc.revision++; bumpContinuityMutationEpochInDoc(doc);
  pruneContinuityTerminalMap(doc.checkBacks, (cb) => cb.status === "completed" || cb.status === "cancelled");
  return cloneContinuity(record);
}

function assertCheckBackVersionMatch(
  doc: Readonly<WorkContinuityDurableState>,
  cb: Readonly<CheckBackRecord>,
  guard: { expectedRevision?: number; expectedGeneration?: number; checkParentGoal?: boolean },
): void {
  if (guard.expectedRevision !== undefined && cb.revision !== guard.expectedRevision) {
    throw new KuloHttpError(409, "check_back_version_conflict", "单次复查版本（revision）已变更，请刷新后重试。");
  }
  if (guard.expectedGeneration !== undefined && cb.generation !== guard.expectedGeneration) {
    throw new KuloHttpError(409, "check_back_version_conflict", "单次复查代次（generation）已变更，请刷新后重试。");
  }
  if (guard.checkParentGoal) {
    const parentGoal = doc.goals[cb.goalId];
    if (parentGoal && (
      parentGoal.status === "cancelled"
      || (cb.goalGeneration !== undefined && cb.goalGeneration !== parentGoal.generation)
      || (cb.goalAuthEpoch !== undefined && cb.goalAuthEpoch !== parentGoal.authEpoch)
    )) {
      throw new KuloHttpError(409, "stale_goal_generation", "关联目标已取消或控制代次已变更，单次复查不可继续改期或恢复。");
    }
  }
}

export function rescheduleCheckBackInDoc(
  doc: WorkContinuityDurableState,
  input: { id: string; dueAt: number; now?: number; expectedRevision?: number; expectedGeneration?: number; pendingWakes?: PendingWakesMutableMap },
): CheckBackRecord {
  ensureWorkContinuityState(doc);
  const cb = doc.checkBacks[input.id];
  if (!cb) throw new KuloHttpError(404, "check_back_not_found", "单次复查任务不存在。");
  assertNotBackupRestoreFrozen(isCheckBackBackupFrozen(doc, cb, doc.goals[cb.goalId]));
  assertCheckBackVersionMatch(doc, cb, { ...input, checkParentGoal: true });
  const now = input.now ?? Date.now();
  if (cb.status !== "pending" && cb.status !== "paused") throw planError("当前单次复查状态不可改期。");
  if (typeof input.dueAt !== "number" || !Number.isFinite(input.dueAt) || input.dueAt <= now) throw planError("请选择未来的执行时间。");
  Object.assign(cb, { dueAt: input.dueAt, status: "pending" as const, updatedAt: now });
  delete cb.pauseReason; delete cb.pausedUntil; delete cb.pendingExecution;
  purgePendingWakesForCheckBackInMap(input.pendingWakes, cb.id);
  cb.revision++; advanceCheckBackGenerationInDoc(doc, cb); doc.revision++; bumpContinuityMutationEpochInDoc(doc);
  return cloneContinuity(cb);
}

export function controlCheckBackInDoc(
  doc: WorkContinuityDurableState,
  input: {
    id: string; action: Extract<OngoingTaskAction, "pause" | "resume" | "cancel" | "archive" | "restore" | "reschedule">;
    at?: number; pauseReason?: string; now?: number; expectedRevision?: number; expectedGeneration?: number; pendingWakes?: PendingWakesMutableMap;
  },
): CheckBackRecord {
  ensureWorkContinuityState(doc);
  const cb = doc.checkBacks[input.id];
  if (!cb) throw new KuloHttpError(404, "check_back_not_found", "单次复查任务不存在。");
  const now = input.now ?? Date.now();
  if (input.action === "reschedule") {
    return rescheduleCheckBackInDoc(doc, {
      id: input.id, dueAt: input.at ?? 0, now,
      expectedRevision: input.expectedRevision, expectedGeneration: input.expectedGeneration, pendingWakes: input.pendingWakes,
    });
  }
  if (input.action === "resume" || input.action === "restore") {
    assertNotBackupRestoreFrozen(isCheckBackBackupFrozen(doc, cb, doc.goals[cb.goalId]));
  }
  assertCheckBackVersionMatch(doc, cb, { ...input, checkParentGoal: input.action === "resume" });
  if (input.action === "archive" || input.action === "restore") {
    if (input.action === "archive") cb.archived = true; else delete cb.archived;
    cb.revision++; cb.updatedAt = now; doc.revision++; bumpContinuityMutationEpochInDoc(doc);
    return cloneContinuity(cb);
  }
  if (input.action === "cancel") {
    if (cb.status === "completed" || cb.status === "cancelled") throw planError("单次复查已结束。");
    cb.status = "cancelled"; delete cb.pauseReason; delete cb.pausedUntil; delete cb.pendingExecution;
    purgePendingWakesForCheckBackInMap(input.pendingWakes, cb.id);
  } else if (input.action === "pause") {
    if (cb.status === "completed" || cb.status === "cancelled") throw planError("当前单次复查无法暂停。");
    cb.status = "paused"; cb.pauseReason = input.pauseReason ?? reasonText.owner_paused; delete cb.pausedUntil; delete cb.pendingExecution;
    purgePendingWakesForCheckBackInMap(input.pendingWakes, cb.id);
  } else {
    if (cb.status !== "paused") throw planError("仅已暂停的单次复查可恢复。");
    const resumeDue = input.at ?? cb.dueAt;
    if (resumeDue <= now) throw planError("请选择未来的执行时间。");
    cb.dueAt = resumeDue; cb.status = "pending"; delete cb.pauseReason; delete cb.pausedUntil; delete cb.pendingExecution;
  }
  cb.revision++; advanceCheckBackGenerationInDoc(doc, cb); cb.updatedAt = now; doc.revision++; bumpContinuityMutationEpochInDoc(doc);
  return cloneContinuity(cb);
}

export interface ClaimCheckBackInput {
  id: string;
  expectedGeneration: number;
  claimant: CheckBackClaimant;
  now: number;
  receiptGoalId?: string;
  receiptTicketId?: string;
  receiptRunEpoch?: number;
  receiptSummary?: string;
  asstDoc?: Readonly<AssistantDurableState>;
  grants?: Readonly<Record<string, WorkAuthorityGrant>>;
  pendingWakes?: PendingWakesMutableMap;
}

function cancelStaleCheckBackInDoc(
  doc: WorkContinuityDurableState, cb: CheckBackRecord, outcome: string | undefined, now: number, pendingWakes?: PendingWakesMutableMap,
): void {
  cb.status = "cancelled";
  if (outcome) cb.lastOutcome = outcome;
  delete cb.pauseReason; delete cb.pausedUntil; delete cb.pendingExecution;
  advanceCheckBackGenerationInDoc(doc, cb);
  purgePendingWakesForCheckBackInMap(pendingWakes, cb.id);
  cb.revision++; cb.updatedAt = now; doc.revision++; bumpContinuityMutationEpochInDoc(doc);
}

export function claimCheckBackInDoc(
  doc: WorkContinuityDurableState, stateDoc: Readonly<KuloDurableState>, input: ClaimCheckBackInput,
): ClaimCheckBackResult {
  ensureWorkContinuityState(doc);
  const cb = doc.checkBacks[input.id];
  if (!cb) return { claimed: false, reason: "not_found" };
  const topic = stateDoc.topics?.[cb.topicId], parentGoal = doc.goals[cb.goalId];
  if (isCheckBackBackupFrozen(doc, cb, parentGoal)) {
    if (cb.status === "paused") return { claimed: false, reason: "paused", record: cloneContinuity(cb) };
    assertNotBackupRestoreFrozen(true);
  }
  const topicInvalid = Boolean(topic && (topic.deletedAt !== undefined || topic.archivedFromRoot || topic.archived || Number(topic.conversationId) !== cb.conversationId));
  if (parentGoal?.status === "cancelled" || topicInvalid) {
    if (cb.status === "pending" || cb.status === "paused" || cb.status === "claimed") {
      cancelStaleCheckBackInDoc(doc, cb, undefined, input.now, input.pendingWakes);
    }
    return { claimed: false, reason: "cancelled", record: cloneContinuity(cb) };
  }
  if (parentGoal && ((cb.goalGeneration !== undefined && cb.goalGeneration !== parentGoal.generation) || (cb.goalAuthEpoch !== undefined && cb.goalAuthEpoch !== parentGoal.authEpoch))) {
    if (cb.status === "pending" || cb.status === "paused" || cb.status === "claimed") {
      cancelStaleCheckBackInDoc(doc, cb, "stale_goal_generation", input.now, input.pendingWakes);
    }
    return { claimed: false, reason: "stale_generation", record: cloneContinuity(cb) };
  }
  if (input.claimant === "receipt") {
    const tkAuth = verifySettledTicketAuthorityForCheckBackInDocs({
      stateDoc, asstDoc: input.asstDoc, grants: input.grants, cb, parentGoal,
      receiptTicketId: input.receiptTicketId, receiptRunEpoch: input.receiptRunEpoch,
    });
    if (!tkAuth.ok) return { claimed: false, reason: tkAuth.reason, record: cloneContinuity(cb) };
  } else {
    const tkAuth = verifySettledTicketAuthorityForCheckBackInDocs({
      stateDoc, asstDoc: input.asstDoc, grants: input.grants, cb, parentGoal,
    });
    if (!tkAuth.ok) {
      if (cb.status === "pending" || cb.status === "paused" || cb.status === "claimed") {
        cancelStaleCheckBackInDoc(doc, cb, "stale_ticket_authority", input.now, input.pendingWakes);
      }
      return { claimed: false, reason: tkAuth.reason, record: cloneContinuity(cb) };
    }
  }
  if (cb.status === "pending" && input.claimant === "timer" && cb.dueAt > input.now) {
    return { claimed: false, reason: "not_yet_due", record: cloneContinuity(cb) };
  }
  if (cb.status === "pending" && cb.generation === input.expectedGeneration) {
    const claimedGeneration = advanceCheckBackGenerationInDoc(doc, cb);
    const pendingExecution: CheckBackPendingExecution = compact({
      claimedGeneration,
      claimant: input.claimant,
      claimedAt: input.now,
      ...(input.claimant === "receipt" ? {
        receiptGoalId: input.receiptGoalId ?? cb.goalId,
        receiptTicketId: normalizeContinuityTicketId(input.receiptTicketId) ?? cb.ticketId ?? parentGoal?.ticketId,
        receiptRunEpoch: input.receiptRunEpoch ?? cb.ticketRunEpoch ?? parentGoal?.ticketRunEpoch,
        receiptSummary: input.receiptSummary,
      } : {}),
    });
    Object.assign(cb, {
      status: "claimed" as const, claimedBy: input.claimant, claimedAt: input.now,
      pendingExecution, updatedAt: input.now,
    });
    cb.revision++; doc.revision++; bumpContinuityMutationEpochInDoc(doc);
    return { claimed: true, record: cloneContinuity(cb) };
  }
  if (cb.status === "claimed") return { claimed: false, reason: "already_claimed", record: cloneContinuity(cb) };
  if (cb.status === "cancelled") {
    return { claimed: false, reason: cb.lastOutcome === "stale_goal_generation" && cb.generation !== input.expectedGeneration ? "stale_generation" : "cancelled", record: cloneContinuity(cb) };
  }
  if (cb.status === "paused") return { claimed: false, reason: "paused", record: cloneContinuity(cb) };
  if (cb.status === "completed") return { claimed: false, reason: cb.claimedBy && cb.generation === input.expectedGeneration + 1 ? "already_claimed" : "completed", record: cloneContinuity(cb) };
  return { claimed: false, reason: "stale_generation", record: cloneContinuity(cb) };
}

export function verifyClaimedCheckBackBeforeDispatchInDocs(
  doc: WorkContinuityDurableState, stateDoc: Readonly<KuloDurableState>,
  asstDoc: Readonly<AssistantDurableState> | undefined, grants: Readonly<Record<string, WorkAuthorityGrant>> | undefined,
  input: { id: string; expectedGeneration: number; now: number; pendingWakes?: PendingWakesMutableMap },
): VerifyClaimedCheckBackResult {
  ensureWorkContinuityState(doc);
  const cb = doc.checkBacks[input.id];
  if (cb) assertNotBackupRestoreFrozen(isCheckBackBackupFrozen(doc, cb, doc.goals[cb.goalId]));
  if (!cb || cb.status !== "claimed" || cb.generation !== input.expectedGeneration) {
    return { ok: false, reason: "not_claimed", invalidated: false };
  }
  if (cb.pendingExecution && cb.pendingExecution.claimedGeneration !== input.expectedGeneration) {
    return { ok: false, reason: "not_claimed", invalidated: false };
  }
  const fail = evaluateClaimedCheckBackDispatchFailureInDocs({
    cb, parentGoal: doc.goals[cb.goalId], stateDoc, asstDoc, grants,
  });
  if (fail) {
    cancelStaleCheckBackInDoc(doc, cb, fail.outcome, input.now, input.pendingWakes);
    return { ok: false, reason: fail.reason, invalidated: true };
  }
  return { ok: true, record: cloneContinuity(cb) };
}

export function invalidateClaimedCheckBackInDoc(
  doc: WorkContinuityDurableState,
  input: { id: string; expectedGeneration: number; outcome: string; now: number; pendingWakes?: PendingWakesMutableMap },
): CheckBackRecord | null {
  ensureWorkContinuityState(doc);
  const cb = doc.checkBacks[input.id];
  if (!cb || cb.status !== "claimed" || cb.generation !== input.expectedGeneration) return null;
  cancelStaleCheckBackInDoc(doc, cb, input.outcome, input.now, input.pendingWakes);
  return cloneContinuity(cb);
}

export function completeCheckBackInDoc(
  doc: WorkContinuityDurableState,
  input: {
    id: string; expectedGeneration: number; outcome?: string; now?: number;
    stateDoc?: Readonly<KuloDurableState>;
    asstDoc?: Readonly<AssistantDurableState>;
    grants?: Readonly<Record<string, WorkAuthorityGrant>>;
    pendingWakes?: PendingWakesMutableMap;
  },
): CheckBackRecord | null {
  ensureWorkContinuityState(doc);
  const cb = doc.checkBacks[input.id], parentGoal = cb ? doc.goals[cb.goalId] : undefined;
  if (cb) assertNotBackupRestoreFrozen(isCheckBackBackupFrozen(doc, cb, parentGoal));
  if (!cb || cb.status !== "claimed" || cb.generation !== input.expectedGeneration) return null;
  if (cb.pendingExecution && cb.pendingExecution.claimedGeneration !== input.expectedGeneration) return null;
  const now = input.now ?? Date.now();
  if (parentGoal && (
    parentGoal.status === "cancelled"
    || (cb.goalGeneration !== undefined && cb.goalGeneration !== parentGoal.generation)
    || (cb.goalAuthEpoch !== undefined && cb.goalAuthEpoch !== parentGoal.authEpoch)
  )) {
    cancelStaleCheckBackInDoc(doc, cb, parentGoal.status === "cancelled" ? "goal_cancelled" : "stale_goal_generation", now, input.pendingWakes);
    return null;
  }
  if (input.stateDoc) {
    if (!resolveValidContinuityTopic(input.stateDoc, cb.topicId, cb.conversationId)) {
      cancelStaleCheckBackInDoc(doc, cb, "invalid_topic", now, input.pendingWakes);
      return null;
    }
    const tkAuth = verifySettledTicketAuthorityForCheckBackInDocs({
      stateDoc: input.stateDoc, asstDoc: input.asstDoc, grants: input.grants, cb, parentGoal,
      receiptTicketId: cb.pendingExecution?.receiptTicketId,
      receiptRunEpoch: cb.pendingExecution?.receiptRunEpoch,
    });
    if (!tkAuth.ok) {
      cancelStaleCheckBackInDoc(doc, cb, "stale_ticket_authority", now, input.pendingWakes);
      return null;
    }
  }
  delete cb.pendingExecution;
  Object.assign(cb, { status: "completed" as const, lastOutcome: input.outcome?.trim() || "已完成单次复查", updatedAt: now });
  cb.revision++; doc.revision++; bumpContinuityMutationEpochInDoc(doc);
  return cloneContinuity(cb);
}

export function recoverCheckBacksInDoc(
  doc: WorkContinuityDurableState, stateDoc: Readonly<KuloDurableState>, now: number,
): { due: CheckBackRecord[]; upcoming: CheckBackRecord[]; interruptedClaimed: CheckBackRecord[] } {
  ensureWorkContinuityState(doc);
  const hasTopics = Boolean(stateDoc.topics && Object.keys(stateDoc.topics).length > 0);
  const due: CheckBackRecord[] = [], upcoming: CheckBackRecord[] = [], interruptedClaimed: CheckBackRecord[] = [];
  for (const cb of Object.values(doc.checkBacks)) {
    if (isCheckBackBackupFrozen(doc, cb, doc.goals[cb.goalId])) continue;
    const isCrashClaimed = cb.status === "claimed" && cb.pendingExecution !== undefined && cb.pendingExecution.claimedGeneration === cb.generation;
    if (cb.status !== "pending" && !isCrashClaimed) continue;
    if (isCrashClaimed) {
      interruptedClaimed.push(cloneContinuity(cb));
      continue;
    }
    const tp = stateDoc.topics?.[cb.topicId], g = doc.goals[cb.goalId];
    if (hasTopics && (!tp || tp.deletedAt !== undefined || tp.archived || tp.archivedFromRoot || Number(tp.conversationId) !== cb.conversationId)) continue;
    if (g && (g.status === "cancelled" || (cb.goalGeneration !== undefined && cb.goalGeneration !== g.generation) || (cb.goalAuthEpoch !== undefined && cb.goalAuthEpoch !== g.authEpoch))) continue;
    (cb.dueAt <= now ? due : upcoming).push(cloneContinuity(cb));
  }
  due.sort((a, b) => a.dueAt - b.dueAt); upcoming.sort((a, b) => a.dueAt - b.dueAt);
  interruptedClaimed.sort((a, b) => (a.pendingExecution?.claimedAt ?? a.dueAt) - (b.pendingExecution?.claimedAt ?? b.dueAt));
  return { due, upcoming, interruptedClaimed };
}

export type CheckBackScheduleListener = (ctx: Context) => void | Promise<void>;
const checkBackListenersByHarness = new WeakMap<Harness, Set<CheckBackScheduleListener>>();

export function registerCheckBackScheduleListener(harness: Harness, listener: CheckBackScheduleListener): () => void {
  let set = checkBackListenersByHarness.get(harness);
  if (!set) { set = new Set(); checkBackListenersByHarness.set(harness, set); }
  set.add(listener);
  return () => { set?.delete(listener); };
}

export async function notifyCheckBackScheduleChanged(
  harness: Harness, onCheckBackScheduleChanged?: CheckBackScheduleListener, ctx: Context = BG,
): Promise<void> {
  const fns = new Set<CheckBackScheduleListener>(checkBackListenersByHarness.get(harness));
  if (onCheckBackScheduleChanged) fns.add(onCheckBackScheduleChanged);
  await Promise.allSettled([...fns].map((fn) => Promise.resolve(fn(ctx))));
}

export function canCallerMutateGoalInDocs(
  st: Readonly<KuloDurableState>, asst: Readonly<AssistantDurableState>,
  grants: Readonly<Record<string, WorkAuthorityGrant>>, caller: ScheduleCaller, goal: Readonly<GoalRecord>, targetTopicId: string,
): boolean {
  const grant = grants[`goal:${goal.id}`] ?? grants[goal.id]
    ?? grants[`topic:${goal.topicId}`] ?? (grants[goal.topicId]?.kind === "topic" ? grants[goal.topicId] : undefined);
  if (grant) {
    return evaluateCrossAgentWorkAuthority(st, asst, caller as CrossAgentWorkCaller, {
      targetKey: grant.targetKey, kind: grant.kind, topicId: goal.topicId, projectId: goal.projectId, ownerId: goal.owner,
    }, grant).control;
  }
  return canControlScheduleTarget(st, caller, { topicId: targetTopicId, explicitOwnerId: goal.owner });
}

export function canCallerControlCheckBackInDocs(
  st: Readonly<KuloDurableState>, asst: Readonly<AssistantDurableState>,
  grants: Readonly<Record<string, WorkAuthorityGrant>>, caller: ScheduleCaller,
  cont: Readonly<WorkContinuityDurableState>, cb: Readonly<CheckBackRecord>,
): boolean {
  if (!resolveValidContinuityTopic(st, cb.topicId, cb.conversationId)) return false;
  const goal = cont.goals[cb.goalId];
  if (!goal) return canControlScheduleTarget(st, caller, { topicId: cb.topicId });
  if (!canCallerMutateGoalInDocs(st, asst, grants, caller, goal, goal.topicId)) return false;
  if (cb.topicId !== goal.topicId) {
    const cbTopicGrant = grants[`topic:${cb.topicId}`] ?? (grants[cb.topicId]?.kind === "topic" ? grants[cb.topicId] : undefined);
    const canControlCbTopic = cbTopicGrant
      ? evaluateCrossAgentWorkAuthority(st, asst, caller as CrossAgentWorkCaller, {
          targetKey: cbTopicGrant.targetKey, kind: "topic", topicId: cb.topicId,
        }, cbTopicGrant).control
      : canControlScheduleTarget(st, caller, { topicId: cb.topicId });
    if (!canControlCbTopic) return false;
  }
  return true;
}

export function authorizeCreateGoalInDocs(
  cont: WorkContinuityDurableState, st: Readonly<KuloDurableState>, asst: Readonly<AssistantDurableState>,
  caller: ScheduleCaller,
  input: Omit<CreateGoalInput, "topicId" | "conversationId" | "userWords"> & { conversationId: number; topicId?: string; userWords?: string },
  fallbackUserText: string,
  grants?: Readonly<Record<string, WorkAuthorityGrant>>,
): GoalRecord {
  const mapped = st.conversationToTopic?.[String(input.conversationId)] ?? (isActiveRootConversation(input.conversationId, st) ? "root" : "");
  const topicId = input.topicId?.trim() || mapped || caller.topicId;
  if (!topicId || (mapped && topicId !== mapped) || !canControlScheduleTarget(st, caller, { topicId, explicitOwnerId: input.owner ?? caller.callerId })) {
    throw scheduleAuthorityDenied("当前会话无权在该话题创建或控制目标。");
  }
  return createGoalInDoc(cont, st, asst, {
    ...input, topicId, conversationId: input.conversationId,
    owner: input.owner ?? caller.callerId, userWords: input.userWords?.trim() || fallbackUserText || input.assistantDistillation,
  }, { grants, caller, requireKnownTicket: true });
}

export function authorizeScheduleCheckBackInDocs(
  cont: WorkContinuityDurableState, st: Readonly<KuloDurableState>, asst: Readonly<AssistantDurableState>,
  grants: Readonly<Record<string, WorkAuthorityGrant>>, caller: ScheduleCaller,
  input: Omit<ScheduleCheckBackInput, "topicId" | "conversationId"> & { conversationId: number; topicId?: string },
): CheckBackRecord {
  ensureWorkContinuityState(cont);
  const goal = cont.goals[input.goalId];
  if (!goal) throw new KuloHttpError(404, "goal_not_found", "关联目标（Goal）不存在。");
  assertNotBackupRestoreFrozen(isGoalBackupFrozen(cont, goal));
  if (goal.status === "cancelled") throw new KuloHttpError(409, "goal_cancelled", "关联目标已取消，无法预约复查。");
  if (!canCallerMutateGoalInDocs(st, asst, grants, caller, goal, goal.topicId)) {
    throw scheduleAuthorityDenied("当前会话未持有该目标的控制权（owner），无法预约单次复查。");
  }
  const mapped = st.conversationToTopic?.[String(input.conversationId)] ?? (isActiveRootConversation(input.conversationId, st) ? "root" : "");
  const ownerTarget = resolveEffectiveGoalOwnerTopicInState(st, goal, grants);
  const rawExplicitTopic = input.topicId?.trim();
  const effectiveExplicitTopic = rawExplicitTopic && ownerTarget.ownerId !== "kulo" && rawExplicitTopic === "root" && goal.topicId === "root"
    ? ownerTarget.topicId
    : rawExplicitTopic;
  const topicId = effectiveExplicitTopic || ownerTarget.topicId || mapped || caller.topicId;
  if (effectiveExplicitTopic && mapped && effectiveExplicitTopic !== mapped
      && effectiveExplicitTopic !== goal.topicId && effectiveExplicitTopic !== ownerTarget.topicId) {
    throw scheduleAuthorityDenied("当前会话未持有该目标的控制权（owner），无法预约单次复查。");
  }
  if (topicId !== goal.topicId && !canControlScheduleTarget(st, caller, { topicId })) {
    const topicGrant = grants[`topic:${topicId}`] ?? (grants[topicId]?.kind === "topic" ? grants[topicId] : undefined);
    const okTopic = topicGrant && evaluateCrossAgentWorkAuthority(st, asst, caller as CrossAgentWorkCaller, {
      targetKey: topicGrant.targetKey, kind: "topic", topicId,
    }, topicGrant).control;
    if (!okTopic) throw scheduleAuthorityDenied("当前会话无权在目标话题下预约单次复查。");
  }
  const conversationId = st.topics?.[topicId]?.conversationId
    ?? (topicId === ownerTarget.topicId ? ownerTarget.conversationId : (topicId === goal.topicId ? goal.conversationId : input.conversationId));
  return scheduleCheckBackInDoc(cont, {
    ...input, topicId, conversationId,
  }, { stateDoc: st, asstDoc: asst, grants, caller, requireKnownTicket: true });
}

export function authorizeControlCheckBackInDocs(
  cont: WorkContinuityDurableState, st: Readonly<KuloDurableState>, asst: Readonly<AssistantDurableState>,
  grants: Readonly<Record<string, WorkAuthorityGrant>>, caller: ScheduleCaller,
  input: {
    id: string;
    action: Extract<OngoingTaskAction, "pause" | "resume" | "cancel" | "archive" | "restore" | "reschedule">;
    at?: number; now?: number; expectedRevision?: number; expectedGeneration?: number; pendingWakes?: PendingWakesMutableMap;
  },
): CheckBackRecord {
  ensureWorkContinuityState(cont);
  const cb = cont.checkBacks[input.id];
  if (!cb) throw new KuloHttpError(404, "check_back_not_found", "单次复查任务不存在。");
  assertNotBackupRestoreFrozen(isCheckBackBackupFrozen(cont, cb, cont.goals[cb.goalId]));
  if (!canCallerControlCheckBackInDocs(st, asst, grants, caller, cont, cb)) {
    throw scheduleAuthorityDenied("当前会话无权控制该单次复查任务。");
  }
  if (input.action === "reschedule" && input.expectedRevision === undefined && input.expectedGeneration === undefined) {
    throw new KuloHttpError(409, "check_back_version_required", "改期单次复查必须提供 expectedRevision 或 expectedGeneration 核验旧记录版本。");
  }
  return controlCheckBackInDoc(cont, input);
}
export { CONTINUITY_BACKUP_RESTORE_PAUSE_REASON };
