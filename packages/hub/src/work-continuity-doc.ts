import { randomUUID } from "node:crypto";
import { defineDoc, type JsonObject } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import type { AssistantWatchRule, OngoingTaskAction, TicketRecord } from "@kulo/protocol";
import type { AssistantDurableState } from "./assistant-state.js";
import { KuloHttpError } from "./core/errors.js";
import { compact, isRecord } from "./core/validation.js";
import type { Harness } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import { watchSources } from "./ongoing-plan.js";
import { planError, reasonText } from "./ongoing-plan.js";
import { computeQuietHoursEndAfter, evaluateEffectiveQuietWindow, isWithinQuietHours } from "./quiet-window.js";
import type { StoredCheckin } from "./recurring-calendar.js";
import {
  canControlScheduleTarget, canInspectScheduleTarget, computeWorkTargetAuthEpoch, evaluateCrossAgentWorkAuthority,
  scheduleAuthorityDenied, type CrossAgentWorkCaller, type ScheduleCaller, type WorkAuthorityGrant,
} from "./schedule-authority.js";
import { isActiveRootConversation, isTicketUnfinished, type KuloDurableState } from "./state.js";

export { computeQuietHoursEndAfter, evaluateEffectiveQuietWindow, isWithinQuietHours };

export interface GoalAcceptanceCriterion { id: string; description: string; required: boolean }
export interface GoalCheckpoint { id: string; summary: string; assetId?: string; at: number }
export type GoalStatus = "active" | "waiting" | "paused" | "blocked" | "completed" | "cancelled";
export interface GoalRecord {
  id: string; topicId: string; conversationId: number; projectId?: string | null;
  userWords: string; assistantDistillation: string; owner: string; supervisors: string[];
  acceptanceCriteria: ReadonlyArray<GoalAcceptanceCriterion>; stopCondition: string; deliveryTarget: string;
  monitoringSignal?: string; researchOutputFingerprint?: string;
  checkpoints: ReadonlyArray<GoalCheckpoint>; status: GoalStatus;
  revision: number; generation: number; authEpoch: string; consecutiveNoProgress: number;
  lastGrantRevision?: number; lastGrantUpdatedAt?: number;
  createdAt: number; updatedAt: number;
}

export type DecisionBasisStatus = "active" | "challenged" | "revised";
export interface DecisionBasisRecord {
  id: string; goalId?: string; topicId: string; conversationId: number;
  claim: string; assumptions: string[]; evidenceRefs: string[];
  sourceWatermarks?: Record<string, string>; status: DecisionBasisStatus; revisedBy?: string;
  createdAt: number; updatedAt: number;
}

export type WorkCommitmentActor = "kulo" | "user";
export type WorkCommitmentEpistemic = "confirmed" | "inferred";
export type WorkCommitmentStatus = "owed" | "deferred" | "fulfilled" | "cancelled";
export interface WorkCommitmentRecord {
  id: string; goalId?: string; topicId: string; conversationId: number; projectId?: string | null;
  actor: WorkCommitmentActor; summary: string; epistemic: WorkCommitmentEpistemic;
  evidenceRefs: string[]; recordedAt: number; baselineEntryId?: number; dueAt?: number;
  status: WorkCommitmentStatus; deliveryRecordKey?: string; updatedAt: number;
}

export type CheckBackStatus = "pending" | "paused" | "claimed" | "completed" | "cancelled";
export type CheckBackClaimant = "timer" | "receipt";
export interface CheckBackPendingExecution {
  claimedGeneration: number;
  claimant: CheckBackClaimant;
  claimedAt: number;
}
export interface CheckBackRecord {
  id: string; goalId: string; ticketId?: string; topicId: string; conversationId: number; title: string;
  revision: number; generation: number; goalGeneration?: number; goalAuthEpoch?: string;
  dueAt: number; stopCondition: string; deliveryTarget: string;
  status: CheckBackStatus; claimedBy?: CheckBackClaimant; claimedAt?: number;
  pendingExecution?: CheckBackPendingExecution; lastOutcome?: string;
  archived?: boolean; pauseReason?: string; pausedUntil?: number; createdAt: number; updatedAt: number;
}

export interface WorkContinuityDurableState {
  revision: number; checkBackSeq?: number; proactivePreferencesRevision?: number;
  proactivePreferencesSnapshot?: string; proactivePreferencesCommands?: Record<string, number>;
  proactivePreferencesCommandDigests?: Record<string, string>;
  goalGenerationHighWater?: Record<string, number>;
  goalGrantRevisionHighWater?: Record<string, number>;
  goals: Record<string, GoalRecord>; decisionBases: Record<string, DecisionBasisRecord>;
  commitments: Record<string, WorkCommitmentRecord>; checkBacks: Record<string, CheckBackRecord>;
}

export interface CreateGoalInput {
  id?: string; topicId: string; conversationId: number; projectId?: string | null; userWords: string; assistantDistillation: string;
  owner?: string; supervisors?: readonly string[]; acceptanceCriteria?: ReadonlyArray<GoalAcceptanceCriterion>; stopCondition: string;
  deliveryTarget: string; monitoringSignal?: string; researchOutputFingerprint?: string;
  checkpoints?: ReadonlyArray<{ id?: string; summary: string; assetId?: string; at?: number }>; status?: GoalStatus; authEpoch?: string; now?: number;
}
export interface RecordDecisionBasisInput {
  id?: string; goalId?: string; topicId: string; conversationId: number;
  claim: string; assumptions?: readonly string[]; evidenceRefs?: readonly string[];
  sourceWatermarks?: Record<string, string>; status?: DecisionBasisStatus; revisedBy?: string; now?: number;
}
export interface RecordWorkCommitmentInput {
  id?: string; goalId?: string; topicId: string; conversationId: number; projectId?: string | null;
  actor: WorkCommitmentActor; summary: string; epistemic: WorkCommitmentEpistemic;
  evidenceRefs?: readonly string[]; recordedAt?: number; baselineEntryId?: number; dueAt?: number; status?: WorkCommitmentStatus; deliveryRecordKey?: string; now?: number;
}
export interface ScheduleCheckBackInput {
  id?: string; goalId: string; ticketId?: string; topicId: string; conversationId: number;
  title: string; dueAt: number; stopCondition: string; deliveryTarget: string; now?: number;
}
export type ClaimCheckBackResult =
  | { claimed: true; record: CheckBackRecord }
  | { claimed: false; reason: "not_found" | "not_yet_due" | "already_claimed" | "cancelled" | "paused" | "completed" | "stale_generation"; record?: CheckBackRecord };
export interface AgendaSummaryItem {
  kind: "goal" | "commitment" | "check_back" | "checkin" | "watch" | "ticket";
  id: string; topicId: string; title: string; status: string; dueAt?: number; owner?: string;
}
export interface AuthorizedAgendaView {
  goals: GoalRecord[]; commitments: WorkCommitmentRecord[]; checkBacks: CheckBackRecord[];
  checkins: StoredCheckin[]; watchRules: AssistantWatchRule[]; tickets: TicketRecord[]; items: AgendaSummaryItem[];
}
export interface QueryAuthorizedAgendaOptions { now?: number; includeCompleted?: boolean; projectId?: string | null }

export const MAX_CHECKPOINTS_PER_GOAL = 32, MAX_CHECKPOINT_SUMMARY_CHARS = 1_000, MAX_TERMINAL_RECORDS = 160;
const BARE_HOST_PATH_RE = /(?:^|[\s"'`(])(?:file:\/\/|\/(?:Users|home|private|var|tmp|etc|opt|srv)\/[^\s"'`)]+|[A-Za-z]:\\[^\s"'`)]+)/i;

export const WorkContinuityDoc = defineDoc<WorkContinuityDurableState & JsonObject>({
  kind: "kulo.work_continuity", version: 1, scope: "session",
  initial: () => ({
    revision: 0, checkBackSeq: 0, proactivePreferencesRevision: 0,
    goalGenerationHighWater: {}, goalGrantRevisionHighWater: {},
    goals: {}, decisionBases: {}, commitments: {}, checkBacks: {},
  }) as unknown as WorkContinuityDurableState & JsonObject,
  checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 16,
});

export const cloneContinuity = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
export const continuityUid = (prefix: string) => `${prefix}-${randomUUID().replaceAll("-", "").slice(0, 10)}`;
export function reqContinuityText(raw: string | undefined, field: string, max = 2_000): string {
  const v = typeof raw === "string" ? raw.trim() : "";
  if (!v) throw new KuloHttpError(400, "invalid_work_continuity", `${field} 不能为空。`);
  return v.slice(0, max);
}
export const cleanContinuityRefs = (refs: readonly string[] | undefined): string[] =>
  Array.isArray(refs) ? [...new Set(refs.map((r) => (typeof r === "string" ? r.trim() : "")).filter(Boolean))] : [];

export const resolveRecordTopicId = (state: Readonly<KuloDurableState>, topicId: string | undefined, cid?: number): string =>
  (cid !== undefined && cid > 0 ? state.conversationToTopic?.[String(cid)] : undefined) || topicId?.trim() || "root";

export const redactContinuitySummary = (s: string, max: number) =>
  P.redactSecrets(P.redactSensitiveText(s)).replace(/\s+/g, " ").trim().slice(0, max);

export function ensureWorkContinuityState(doc: WorkContinuityDurableState): void {
  if (typeof doc.revision !== "number" || !Number.isFinite(doc.revision)) doc.revision = 0;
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

export function validateGoalCheckpoint(cp: { id?: string; summary: string; assetId?: string; at: number }): GoalCheckpoint {
  const summary = reqContinuityText(cp.summary, "checkpoint.summary", MAX_CHECKPOINT_SUMMARY_CHARS + 1);
  if (summary.length > MAX_CHECKPOINT_SUMMARY_CHARS) throw new KuloHttpError(400, "checkpoint_too_long", "长产物请存入托管 Asset Store 并仅在检查点保存 assetId 引用。");
  if (BARE_HOST_PATH_RE.test(summary)) throw new KuloHttpError(400, "bare_path_forbidden", "Goal 检查点摘要严禁暴露裸文件系统路径。");
  let assetId: string | undefined;
  if (cp.assetId !== undefined) {
    const raw = cp.assetId.trim();
    if (!raw || /[\\/~\0]|\.\.|^file:/i.test(raw)) throw new KuloHttpError(400, "bare_path_forbidden", "检查点长产物仅允许托管 assetId 引用，严禁传入裸文件系统路径。");
    assetId = raw.slice(0, 128);
  }
  return compact({ id: cp.id?.trim() || continuityUid("cp"), summary, assetId, at: cp.at });
}

export function pruneContinuityTerminalMap<T extends { id: string; updatedAt: number }>(map: Record<string, T>, isTerminal: (item: T) => boolean): void {
  const all = Object.values(map);
  if (all.length > MAX_TERMINAL_RECORDS) all.filter(isTerminal).sort((a, b) => a.updatedAt - b.updatedAt).slice(0, all.length - MAX_TERMINAL_RECORDS).forEach((item) => delete map[item.id]);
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

export const isCommitmentOwed = (c: Pick<WorkCommitmentRecord, "status">): boolean =>
  c.status === "owed" || c.status === "deferred";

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
  opts?: { authoritativeGrant?: Readonly<WorkAuthorityGrant> },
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
      cb.revision++;
      cb.updatedAt = now;
    } else if (cb.goalAuthEpoch !== undefined) {
      cb.goalAuthEpoch = grant.authEpoch;
    }
  }
  doc.revision++;
  return goal;
}

export function projectCrossAgentGoalSummary(
  g: Readonly<GoalRecord>, grant: Readonly<WorkAuthorityGrant>, safeText: (raw: string, max: number) => string,
): GoalRecord | null {
  const dist = safeText(g.assistantDistillation, 240);
  if (!dist) return null;
  return compact({
    id: g.id, topicId: g.topicId, conversationId: 0,
    ...(g.projectId !== undefined ? { projectId: g.projectId } : {}),
    userWords: "", assistantDistillation: dist, owner: grant.ownerId, supervisors: [...grant.supervisors],
    acceptanceCriteria: [], stopCondition: "", deliveryTarget: g.topicId,
    checkpoints: g.checkpoints.slice(-3).map((cp) => ({ id: cp.id, summary: safeText(cp.summary, 200), at: cp.at })).filter((cp) => Boolean(cp.summary)),
    status: g.status, revision: g.revision, generation: grant.generation, authEpoch: "",
    consecutiveNoProgress: g.consecutiveNoProgress, createdAt: g.createdAt, updatedAt: g.updatedAt,
  });
}

export function projectCrossAgentCommitmentSummary(
  c: Readonly<WorkCommitmentRecord>, safeText: (raw: string, max: number) => string,
): WorkCommitmentRecord | null {
  const sum = safeText(c.summary, 240);
  if (!sum) return null;
  return compact({
    id: c.id, ...(c.goalId ? { goalId: c.goalId } : {}), topicId: c.topicId, conversationId: 0,
    ...(c.projectId !== undefined ? { projectId: c.projectId } : {}),
    actor: c.actor, summary: sum, epistemic: c.epistemic, evidenceRefs: [],
    recordedAt: c.recordedAt, ...(c.dueAt !== undefined ? { dueAt: c.dueAt } : {}),
    status: c.status, updatedAt: c.updatedAt,
  });
}

export function projectCrossAgentCheckBackSummary(
  cb: Readonly<CheckBackRecord>, safeText: (raw: string, max: number) => string,
): CheckBackRecord | null {
  const title = safeText(cb.title, 200);
  if (!title) return null;
  return compact({
    id: cb.id, goalId: cb.goalId, topicId: cb.topicId, conversationId: 0, title,
    revision: cb.revision, generation: cb.generation, dueAt: cb.dueAt,
    stopCondition: "", deliveryTarget: cb.topicId, status: cb.status,
    createdAt: cb.createdAt, updatedAt: cb.updatedAt,
  });
}

export function projectCrossAgentTicketSummary(
  t: Readonly<TicketRecord>, safeText: (raw: string, max: number) => string,
): TicketRecord | null {
  const title = safeText(t.title, 120);
  if (!title) return null;
  const repSum = t.latestReport ? safeText(t.latestReport.summary, 240) : "";
  return compact({
    id: t.id, commandId: "", title, goal: safeText(t.userSummary ?? t.title, 200) || title,
    userSummary: t.userSummary ? (safeText(t.userSummary, 200) || undefined) : undefined,
    scope: "summary", role: t.role, status: t.status, envId: "", workspaceDir: "", workerConversationId: 0,
    runEpoch: t.runEpoch, createdAt: t.createdAt, updatedAt: t.updatedAt,
    originTopicId: t.originTopicId, projectId: t.projectId,
    latestReport: t.latestReport && repSum ? { state: t.latestReport.state, summary: repSum, at: t.latestReport.at } : undefined,
  }) as TicketRecord;
}

export function createGoalInDoc(
  doc: WorkContinuityDurableState, stateDoc: Readonly<KuloDurableState>, asstDoc: Readonly<AssistantDurableState>, input: CreateGoalInput,
): GoalRecord {
  ensureWorkContinuityState(doc);
  const now = input.now ?? Date.now(), id = input.id?.trim() || continuityUid("goal");
  if (Object.hasOwn(doc.goals, id) && doc.goals[id] !== undefined) {
    throw new KuloHttpError(409, "goal_already_exists", `目标 '${id}' 已存在，禁止同 ID 覆盖重建。`);
  }
  const generation = Math.max(doc.goalGenerationHighWater![id] ?? 0, 0) + 1;
  doc.goalGenerationHighWater![id] = generation;
  const topicId = reqContinuityText(input.topicId, "topicId", 128), owner = reqContinuityText(input.owner ?? "kulo", "owner", 128);
  const checkpoints = (input.checkpoints ?? []).map((cp) => validateGoalCheckpoint({ ...cp, at: cp.at ?? now })).slice(-MAX_CHECKPOINTS_PER_GOAL);
  const authEpoch = input.authEpoch?.trim() || computeWorkTargetAuthEpoch(stateDoc, asstDoc, {
    targetKey: `goal:${id}`, topicId, projectId: input.projectId, ownerId: owner, generation,
  });
  const record = compact({
    id, topicId, conversationId: input.conversationId, ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
    userWords: reqContinuityText(input.userWords, "userWords", 4_000), assistantDistillation: reqContinuityText(input.assistantDistillation, "assistantDistillation", 2_000),
    owner, supervisors: cleanContinuityRefs(input.supervisors),
    acceptanceCriteria: (input.acceptanceCriteria ?? []).map((c) => ({
      id: reqContinuityText(c.id, "criterion.id", 128), description: reqContinuityText(c.description, "criterion.description", 500), required: Boolean(c.required),
    })),
    stopCondition: reqContinuityText(input.stopCondition, "stopCondition", 500), deliveryTarget: reqContinuityText(input.deliveryTarget, "deliveryTarget", 256),
    monitoringSignal: input.monitoringSignal?.trim() || undefined, researchOutputFingerprint: input.researchOutputFingerprint?.trim() || undefined,
    checkpoints, status: (input.status ?? "active") as GoalStatus, revision: 1, generation, authEpoch, consecutiveNoProgress: 0, createdAt: now, updatedAt: now,
  });
  doc.goals[id] = record; doc.revision++;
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
  goal.revision++; goal.updatedAt = now; doc.revision++;
  return cloneContinuity(goal);
}

export function updateGoalStatusInDoc(
  doc: WorkContinuityDurableState,
  input: { goalId: string; status: GoalStatus; bumpGeneration?: boolean; authEpoch?: string; expectedGeneration?: number; expectedAuthEpoch?: string; actorId?: string; now?: number },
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
      advanceCheckBackGenerationInDoc(doc, cb); cb.revision++; cb.updatedAt = now;
    }
  }
  goal.updatedAt = now; doc.revision++;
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
    evidenceRefs, recordedAt, baselineEntryId: input.baselineEntryId, dueAt: input.dueAt, status: input.status ?? "owed", deliveryRecordKey: input.deliveryRecordKey?.trim() || undefined, updatedAt: now,
  });
  doc.commitments[id] = record; doc.revision++;
  pruneContinuityTerminalMap(doc.commitments, (c) => c.status === "fulfilled" || c.status === "cancelled");
  return cloneContinuity(record);
}

export function scheduleCheckBackInDoc(doc: WorkContinuityDurableState, input: ScheduleCheckBackInput): CheckBackRecord {
  ensureWorkContinuityState(doc);
  const now = input.now ?? Date.now(), id = input.id?.trim() || continuityUid("cb");
  if (typeof input.dueAt !== "number" || !Number.isFinite(input.dueAt) || input.dueAt <= 0) throw planError("请选择有效的复查时间。");
  const goalId = reqContinuityText(input.goalId, "goalId", 128), parentGoal = doc.goals[goalId];
  const generation = Math.max(doc.checkBackSeq ?? 0, doc.checkBacks[id]?.generation ?? 0) + 1;
  doc.checkBackSeq = generation;
  const record: CheckBackRecord = compact({
    id, goalId, ticketId: input.ticketId?.trim() || undefined, topicId: reqContinuityText(input.topicId, "topicId", 128),
    conversationId: input.conversationId, title: reqContinuityText(input.title, "title", 200),
    revision: (doc.checkBacks[id]?.revision ?? 0) + 1, generation,
    goalGeneration: parentGoal?.generation, goalAuthEpoch: parentGoal?.authEpoch,
    dueAt: input.dueAt, stopCondition: reqContinuityText(input.stopCondition, "stopCondition", 500),
    deliveryTarget: reqContinuityText(input.deliveryTarget, "deliveryTarget", 256), status: "pending" as const, createdAt: now, updatedAt: now,
  });
  doc.checkBacks[id] = record; doc.revision++;
  pruneContinuityTerminalMap(doc.checkBacks, (cb) => cb.status === "completed" || cb.status === "cancelled");
  return cloneContinuity(record);
}

export function rescheduleCheckBackInDoc(doc: WorkContinuityDurableState, input: { id: string; dueAt: number; now?: number }): CheckBackRecord {
  ensureWorkContinuityState(doc);
  const cb = doc.checkBacks[input.id];
  if (!cb) throw new KuloHttpError(404, "check_back_not_found", "单次复查任务不存在。");
  const now = input.now ?? Date.now();
  if (cb.status !== "pending" && cb.status !== "paused") throw planError("当前单次复查状态不可改期。");
  if (typeof input.dueAt !== "number" || !Number.isFinite(input.dueAt) || input.dueAt <= now) throw planError("请选择未来的执行时间。");
  Object.assign(cb, { dueAt: input.dueAt, status: "pending" as const, updatedAt: now });
  delete cb.pauseReason; delete cb.pausedUntil; delete cb.pendingExecution;
  cb.revision++; advanceCheckBackGenerationInDoc(doc, cb); doc.revision++;
  return cloneContinuity(cb);
}

export function controlCheckBackInDoc(
  doc: WorkContinuityDurableState,
  input: { id: string; action: Extract<OngoingTaskAction, "pause" | "resume" | "cancel" | "archive" | "restore" | "reschedule">; at?: number; pauseReason?: string; now?: number },
): CheckBackRecord {
  ensureWorkContinuityState(doc);
  const cb = doc.checkBacks[input.id];
  if (!cb) throw new KuloHttpError(404, "check_back_not_found", "单次复查任务不存在。");
  const now = input.now ?? Date.now();
  if (input.action === "reschedule") return rescheduleCheckBackInDoc(doc, { id: input.id, dueAt: input.at ?? 0, now });
  if (input.action === "archive" || input.action === "restore") {
    if (input.action === "archive") cb.archived = true; else delete cb.archived;
    cb.revision++; cb.updatedAt = now; doc.revision++;
    return cloneContinuity(cb);
  }
  if (input.action === "cancel") {
    if (cb.status === "completed" || cb.status === "cancelled") throw planError("单次复查已结束。");
    cb.status = "cancelled"; delete cb.pauseReason; delete cb.pausedUntil; delete cb.pendingExecution;
  } else if (input.action === "pause") {
    if (cb.status === "completed" || cb.status === "cancelled" || (cb.status === "claimed" && !input.pauseReason)) throw planError("当前单次复查无法暂停。");
    cb.status = "paused"; cb.pauseReason = input.pauseReason ?? reasonText.owner_paused; delete cb.pausedUntil; delete cb.pendingExecution;
  } else {
    if (cb.status !== "paused") throw planError("仅已暂停的单次复查可恢复。");
    const resumeDue = input.at ?? cb.dueAt;
    if (resumeDue <= now) throw planError("请选择未来的执行时间。");
    cb.dueAt = resumeDue; cb.status = "pending"; delete cb.pauseReason; delete cb.pausedUntil; delete cb.pendingExecution;
  }
  cb.revision++; advanceCheckBackGenerationInDoc(doc, cb); cb.updatedAt = now; doc.revision++;
  return cloneContinuity(cb);
}

export function claimCheckBackInDoc(
  doc: WorkContinuityDurableState, stateDoc: Readonly<KuloDurableState>,
  input: { id: string; expectedGeneration: number; claimant: CheckBackClaimant; now: number },
): ClaimCheckBackResult {
  ensureWorkContinuityState(doc);
  const cb = doc.checkBacks[input.id];
  if (!cb) return { claimed: false, reason: "not_found" };
  const topic = stateDoc.topics?.[cb.topicId], parentGoal = doc.goals[cb.goalId];
  const topicInvalid = Boolean(topic && (topic.deletedAt !== undefined || topic.archivedFromRoot || topic.archived || Number(topic.conversationId) !== cb.conversationId));
  if (parentGoal?.status === "cancelled" || topicInvalid) {
    if (cb.status === "pending" || cb.status === "paused") {
      cb.status = "cancelled"; delete cb.pendingExecution; advanceCheckBackGenerationInDoc(doc, cb); cb.revision++; cb.updatedAt = input.now; doc.revision++;
    }
    return { claimed: false, reason: "cancelled", record: cloneContinuity(cb) };
  }
  if (parentGoal && ((cb.goalGeneration !== undefined && cb.goalGeneration !== parentGoal.generation) || (cb.goalAuthEpoch !== undefined && cb.goalAuthEpoch !== parentGoal.authEpoch))) {
    if (cb.status === "pending" || cb.status === "paused" || cb.status === "claimed") {
      cb.status = "cancelled"; cb.lastOutcome = "stale_goal_generation"; delete cb.pendingExecution;
      advanceCheckBackGenerationInDoc(doc, cb); cb.revision++; cb.updatedAt = input.now; doc.revision++;
    }
    return { claimed: false, reason: "stale_generation", record: cloneContinuity(cb) };
  }
  if (cb.status === "pending" && input.claimant === "timer" && cb.dueAt > input.now) return { claimed: false, reason: "not_yet_due", record: cloneContinuity(cb) };
  if (cb.status === "pending" && cb.generation === input.expectedGeneration) {
    const claimedGeneration = advanceCheckBackGenerationInDoc(doc, cb);
    Object.assign(cb, {
      status: "claimed" as const, claimedBy: input.claimant, claimedAt: input.now,
      pendingExecution: { claimedGeneration, claimant: input.claimant, claimedAt: input.now }, updatedAt: input.now,
    });
    cb.revision++; doc.revision++;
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

export function completeCheckBackInDoc(
  doc: WorkContinuityDurableState, input: { id: string; expectedGeneration: number; outcome?: string; now?: number },
): CheckBackRecord | null {
  ensureWorkContinuityState(doc);
  const cb = doc.checkBacks[input.id], parentGoal = cb ? doc.goals[cb.goalId] : undefined;
  if (!cb || cb.status !== "claimed" || cb.generation !== input.expectedGeneration) return null;
  if (parentGoal && cb.goalGeneration !== undefined && cb.goalGeneration !== parentGoal.generation) return null;
  delete cb.pendingExecution;
  Object.assign(cb, { status: "completed" as const, lastOutcome: input.outcome?.trim() || "已完成单次复查", updatedAt: input.now ?? Date.now() });
  cb.revision++; doc.revision++;
  return cloneContinuity(cb);
}

export function recoverCheckBacksInDoc(
  doc: WorkContinuityDurableState, stateDoc: Readonly<KuloDurableState>, now: number,
): { due: CheckBackRecord[]; upcoming: CheckBackRecord[]; interruptedClaimed: CheckBackRecord[] } {
  ensureWorkContinuityState(doc);
  const hasTopics = Boolean(stateDoc.topics && Object.keys(stateDoc.topics).length > 0);
  const due: CheckBackRecord[] = [], upcoming: CheckBackRecord[] = [], interruptedClaimed: CheckBackRecord[] = [];
  for (const cb of Object.values(doc.checkBacks)) {
    const isCrashClaimed = cb.status === "claimed" && cb.pendingExecution !== undefined;
    if (cb.status !== "pending" && !isCrashClaimed) continue;
    const tp = stateDoc.topics?.[cb.topicId], g = doc.goals[cb.goalId];
    if (hasTopics && (!tp || tp.deletedAt !== undefined || tp.archived || tp.archivedFromRoot || Number(tp.conversationId) !== cb.conversationId)) continue;
    if (g && (g.status === "cancelled" || (cb.goalGeneration !== undefined && cb.goalGeneration !== g.generation) || (cb.goalAuthEpoch !== undefined && cb.goalAuthEpoch !== g.authEpoch))) continue;
    if (isCrashClaimed) interruptedClaimed.push(cloneContinuity(cb));
    else (cb.dueAt <= now ? due : upcoming).push(cloneContinuity(cb));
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

export function buildAuthorizedAgendaFromDocs(input: {
  continuity: Readonly<WorkContinuityDurableState>;
  stateDoc: Readonly<KuloDurableState>;
  asstDoc: Readonly<AssistantDurableState>;
  checkins: Readonly<Record<string, StoredCheckin>> | undefined;
  grants: Readonly<Record<string, WorkAuthorityGrant>>;
  caller: ScheduleCaller;
  options: QueryAuthorizedAgendaOptions;
  hasTombstone: (raw: string, pid?: string | null) => boolean;
}): AuthorizedAgendaView {
  const { continuity, stateDoc, asstDoc, checkins: checkinsMap, grants, caller, options, hasTombstone } = input;
  const includeDone = options.includeCompleted === true;
  const hasTopics = Boolean(stateDoc.topics && Object.keys(stateDoc.topics).length > 0);
  const findTopicGrant = (tid: string): WorkAuthorityGrant | undefined =>
    grants[`topic:${tid}`] ?? (grants[tid]?.kind === "topic" ? grants[tid] : undefined);
  const resolveValidTopic = (tid: string | undefined, cid?: number): string | null => {
    const mapped = cid !== undefined && cid > 0 ? stateDoc.conversationToTopic?.[String(cid)] : undefined, explicit = tid?.trim();
    if (explicit && mapped && explicit !== mapped) return null;
    const resolved = mapped || explicit || "root";
    if (resolved !== "root") {
      const tp = stateDoc.topics?.[resolved];
      if ((hasTopics && !tp) || tp?.deletedAt !== undefined || tp?.archived || tp?.archivedFromRoot) return null;
      if (tp && cid !== undefined && cid > 0 && Number(tp.conversationId) !== cid) return null;
    }
    return resolved;
  };
  const canRead = (tid: string | undefined, cid?: number) => {
    const resolved = resolveValidTopic(tid, cid);
    return resolved !== null && canInspectScheduleTarget(stateDoc, caller, { topicId: resolved });
  };
  const checkGrant = (
    tid: string | undefined, cid: number | undefined, kind: "ticket" | "goal" | "topic",
    projectId: string | null | undefined, grant: WorkAuthorityGrant | undefined,
  ): WorkAuthorityGrant | null => {
    const resolved = resolveValidTopic(tid, cid);
    if (!resolved || !grant?.authEpoch || grant.topicId !== resolved || caller.isWorker || !caller.topicId || (caller.isAutomaticTurn && resolved !== caller.topicId)) return null;
    const auth = evaluateCrossAgentWorkAuthority(stateDoc, asstDoc, caller as CrossAgentWorkCaller, {
      targetKey: grant.targetKey, kind, topicId: resolved, projectId,
    }, grant);
    return auth.grantValid && (auth.role === "owner" || auth.role === "supervisor") && auth.exists && auth.summary ? grant : null;
  };
  const goalGrantFor = (g: Readonly<GoalRecord>): WorkAuthorityGrant | null => {
    const gTopic = resolveValidTopic(g.topicId, g.conversationId);
    if (!gTopic) return null;
    const cand = grants[`goal:${g.id}`] ?? grants[g.id] ?? findTopicGrant(gTopic);
    if (!cand || (cand.kind === "goal" && g.generation > cand.generation)) return null;
    return checkGrant(g.topicId, g.conversationId, cand.kind, g.projectId ?? stateDoc.topics?.[gTopic]?.projectId, cand);
  };
  const subRecordGrantFor = (
    subTopicId: string | undefined, subCid: number | undefined, subProjId: string | null | undefined, parentGoalId: string | undefined,
  ): WorkAuthorityGrant | null => {
    const subTopic = resolveValidTopic(subTopicId, subCid);
    if (!subTopic) return null;
    const effSubProj = subProjId !== undefined ? subProjId : (stateDoc.topics?.[subTopic]?.projectId ?? null);
    const byTopic = checkGrant(subTopicId, subCid, "topic", effSubProj, findTopicGrant(subTopic));
    if (byTopic) return byTopic;
    const parentGoal = parentGoalId ? continuity.goals[parentGoalId] : undefined;
    if (!parentGoal || parentGoal.status === "cancelled") return null;
    const parentTopic = resolveValidTopic(parentGoal.topicId, parentGoal.conversationId);
    if (!parentTopic || parentTopic !== subTopic || (subCid !== undefined && subCid > 0 && parentGoal.conversationId !== subCid)) return null;
    const effParentProj = parentGoal.projectId !== undefined ? parentGoal.projectId : (stateDoc.topics?.[parentTopic]?.projectId ?? null);
    if ((effSubProj ?? null) !== (effParentProj ?? null)) return null;
    const cand = grants[`goal:${parentGoal.id}`] ?? grants[parentGoal.id];
    if (!cand || cand.kind !== "goal" || parentGoal.generation > cand.generation) return null;
    return checkGrant(subTopicId, subCid, "goal", effSubProj, cand);
  };
  const ticketGrantFor = (t: Readonly<TicketRecord>): WorkAuthorityGrant | null => {
    const tTopic = resolveValidTopic(t.originTopicId, t.originConversationId);
    if (!tTopic) return null;
    const cand = grants[`ticket:${t.id}`] ?? grants[t.id] ?? findTopicGrant(tTopic);
    return checkGrant(t.originTopicId, t.originConversationId, cand?.kind ?? "ticket", t.projectId ?? t.originProjectId ?? stateDoc.topics?.[tTopic]?.projectId, cand);
  };
  const matchProj = (pid?: string | null) => options.projectId === undefined || (pid ?? null) === options.projectId;
  const safeCrossText = (raw: string, max: number, pid?: string | null) => {
    const clean = redactContinuitySummary(raw, max);
    return hasTombstone(clean, pid) ? "" : clean;
  };
  const goals: GoalRecord[] = [];
  for (const g of Object.values(continuity.goals)) {
    const gTopic = resolveValidTopic(g.topicId, g.conversationId), gProj = g.projectId ?? (gTopic ? stateDoc.topics?.[gTopic]?.projectId : undefined);
    if (!gTopic || (!includeDone && (g.status === "completed" || g.status === "cancelled")) || !matchProj(gProj)) continue;
    const direct = canRead(g.topicId, g.conversationId), grant = direct ? null : goalGrantFor(g);
    if (!direct && !grant) continue;
    if (direct && hasTombstone(g.assistantDistillation, gProj)) continue;
    const projected = !direct && grant ? projectCrossAgentGoalSummary(g, grant, (s, m) => safeCrossText(s, m, gProj)) : cloneContinuity(g);
    if (projected) goals.push(projected);
  }
  const commitments: WorkCommitmentRecord[] = [];
  for (const c of Object.values(continuity.commitments)) {
    const cTopic = resolveValidTopic(c.topicId, c.conversationId), cProj = c.projectId ?? (cTopic ? stateDoc.topics?.[cTopic]?.projectId : undefined);
    if (!cTopic || (!includeDone && !isCommitmentOwed(c)) || !matchProj(cProj)) continue;
    const direct = canRead(c.topicId, c.conversationId), grant = direct ? null : subRecordGrantFor(c.topicId, c.conversationId, cProj, c.goalId);
    if (!direct && !grant) continue;
    if (direct) {
      if (!hasTombstone(c.summary, cProj)) commitments.push(cloneContinuity(c));
    } else {
      const projected = projectCrossAgentCommitmentSummary(c, (s, m) => safeCrossText(s, m, cProj));
      if (projected) commitments.push(projected);
    }
  }
  const checkBacks: CheckBackRecord[] = [];
  for (const cb of Object.values(continuity.checkBacks)) {
    const cbTopic = resolveValidTopic(cb.topicId, cb.conversationId), parentGoal = continuity.goals[cb.goalId];
    const cbProj = (cbTopic ? stateDoc.topics?.[cbTopic]?.projectId : undefined) ?? parentGoal?.projectId;
    if (!cbTopic || (!includeDone && (cb.status === "completed" || cb.status === "cancelled")) || !matchProj(cbProj)) continue;
    const direct = canRead(cb.topicId, cb.conversationId), grant = direct ? null : subRecordGrantFor(cb.topicId, cb.conversationId, cbProj, cb.goalId);
    if (!direct && !grant) continue;
    if (direct) {
      if (!hasTombstone(cb.title, cbProj)) checkBacks.push(cloneContinuity(cb));
    } else {
      const projected = projectCrossAgentCheckBackSummary(cb, (s, m) => safeCrossText(s, m, cbProj));
      if (projected) checkBacks.push(projected);
    }
  }
  const checkins = Object.values(checkinsMap ?? {}).filter((c) => (includeDone || (!c.plan?.cancelledAt && !c.work?.completed)) && canRead(c.topicId, c.boundConversationId)).map((c) => (c.domain === "health" ? { ...cloneContinuity(c), title: "健康检查" } : cloneContinuity(c)));
  const watchRules = (asstDoc.watchRules ?? []).filter((w) => (includeDone || (!w.plan?.cancelledAt && (w.status === "active" || w.status === "paused"))) && canRead(w.targetTopicId || "root")).map((w) => (watchSources(w).includes("apple-health") ? { ...cloneContinuity(w), label: "健康关注" } : cloneContinuity(w)));
  const tickets: TicketRecord[] = [], ticketGrantOwners = new Map<string, string>();
  for (const t of Object.values(stateDoc.tickets ?? {})) {
    const tTopic = resolveValidTopic(t.originTopicId, t.originConversationId);
    const pid = t.projectId ?? t.originProjectId ?? (tTopic ? stateDoc.topics?.[tTopic]?.projectId : undefined);
    if (!tTopic || (!includeDone && !isTicketUnfinished(t) && !Boolean(t.schedule && !t.schedule.deletedAt && !t.schedule.plan?.cancelledAt)) || !matchProj(pid)) continue;
    const direct = canRead(t.originTopicId, t.originConversationId), grant = direct ? null : ticketGrantFor(t);
    if (!direct && !grant) continue;
    if (!direct && grant) {
      const projected = projectCrossAgentTicketSummary(t, (s, m) => safeCrossText(s, m, pid));
      if (!projected) continue;
      ticketGrantOwners.set(t.id, grant.ownerId); tickets.push(projected);
    } else if (!hasTombstone(t.title, pid)) tickets.push(cloneContinuity(t));
  }
  const items: AgendaSummaryItem[] = [
    ...goals.map((g) => compact({ kind: "goal" as const, id: g.id, topicId: g.topicId, title: g.assistantDistillation, status: g.status, owner: g.owner })),
    ...commitments.map((c) => compact({ kind: "commitment" as const, id: c.id, topicId: c.topicId, title: c.summary, status: c.status, dueAt: c.dueAt, owner: c.actor })),
    ...checkBacks.map((cb) => compact({ kind: "check_back" as const, id: cb.id, topicId: cb.topicId, title: cb.title, status: cb.status, dueAt: cb.dueAt })),
    ...checkins.map((c) => compact({ kind: "checkin" as const, id: c.id, topicId: c.topicId, title: c.title, status: c.enabled ? "active" : "paused", dueAt: c.nextRunAt ?? undefined })),
    ...watchRules.map((w) => compact({ kind: "watch" as const, id: w.id, topicId: w.targetTopicId ?? "root", title: w.label, status: w.status, dueAt: w.expiresAt })),
    ...tickets.map((t) => compact({ kind: "ticket" as const, id: t.id, topicId: resolveRecordTopicId(stateDoc, t.originTopicId, t.originConversationId), title: t.title, status: t.status, dueAt: t.schedule?.nextRunAt ?? undefined, owner: ticketGrantOwners.get(t.id) ?? t.role })),
  ];
  return { goals, commitments, checkBacks, checkins, watchRules, tickets, items };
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

export function canCallerMutateGoalInDocs(
  st: Readonly<KuloDurableState>, asst: Readonly<AssistantDurableState>,
  grants: Readonly<Record<string, WorkAuthorityGrant>>, caller: ScheduleCaller, goal: Readonly<GoalRecord>, targetTopicId: string,
): boolean {
  if (canControlScheduleTarget(st, caller, { topicId: targetTopicId, explicitOwnerId: goal.owner })) return true;
  const grant = grants[`goal:${goal.id}`] ?? grants[goal.id];
  return evaluateCrossAgentWorkAuthority(st, asst, caller as CrossAgentWorkCaller, {
    targetKey: `goal:${goal.id}`, kind: "goal", topicId: goal.topicId, projectId: goal.projectId, ownerId: goal.owner,
  }, grant).control;
}

export function authorizeCreateGoalInDocs(
  cont: WorkContinuityDurableState, st: Readonly<KuloDurableState>, asst: Readonly<AssistantDurableState>,
  caller: ScheduleCaller,
  input: Omit<CreateGoalInput, "topicId" | "conversationId" | "userWords"> & { conversationId: number; topicId?: string; userWords?: string },
  fallbackUserText: string,
): GoalRecord {
  const mapped = st.conversationToTopic?.[String(input.conversationId)] ?? (isActiveRootConversation(input.conversationId, st) ? "root" : "");
  const topicId = input.topicId?.trim() || mapped || caller.topicId;
  if (!topicId || (mapped && topicId !== mapped) || !canControlScheduleTarget(st, caller, { topicId, explicitOwnerId: input.owner ?? caller.callerId })) {
    throw scheduleAuthorityDenied("当前会话无权在该话题创建或控制目标。");
  }
  return createGoalInDoc(cont, st, asst, {
    ...input, topicId, conversationId: input.conversationId,
    owner: input.owner ?? caller.callerId, userWords: input.userWords?.trim() || fallbackUserText || input.assistantDistillation,
  });
}

export function authorizeScheduleCheckBackInDocs(
  cont: WorkContinuityDurableState, st: Readonly<KuloDurableState>, asst: Readonly<AssistantDurableState>,
  grants: Readonly<Record<string, WorkAuthorityGrant>>, caller: ScheduleCaller,
  input: Omit<ScheduleCheckBackInput, "topicId" | "conversationId"> & { conversationId: number; topicId?: string },
): CheckBackRecord {
  ensureWorkContinuityState(cont);
  const goal = cont.goals[input.goalId];
  if (!goal) throw new KuloHttpError(404, "goal_not_found", "关联目标（Goal）不存在。");
  if (goal.status === "cancelled") throw new KuloHttpError(409, "goal_cancelled", "关联目标已取消，无法预约复查。");
  const mapped = st.conversationToTopic?.[String(input.conversationId)] ?? (isActiveRootConversation(input.conversationId, st) ? "root" : "");
  const topicId = input.topicId?.trim() || goal.topicId || mapped || caller.topicId;
  if ((input.topicId && mapped && input.topicId !== mapped && input.topicId !== goal.topicId) || !canCallerMutateGoalInDocs(st, asst, grants, caller, goal, goal.topicId)) {
    throw scheduleAuthorityDenied("当前会话未持有该目标的控制权（owner），无法预约单次复查。");
  }
  return scheduleCheckBackInDoc(cont, {
    ...input, topicId, conversationId: st.topics?.[topicId]?.conversationId ?? (topicId === goal.topicId ? goal.conversationId : input.conversationId),
  });
}

export function authorizeControlCheckBackInDocs(
  cont: WorkContinuityDurableState, st: Readonly<KuloDurableState>, asst: Readonly<AssistantDurableState>,
  grants: Readonly<Record<string, WorkAuthorityGrant>>, caller: ScheduleCaller,
  input: { id: string; action: Extract<OngoingTaskAction, "pause" | "resume" | "cancel" | "archive" | "restore" | "reschedule">; at?: number; now?: number },
): CheckBackRecord {
  ensureWorkContinuityState(cont);
  const cb = cont.checkBacks[input.id];
  if (!cb) throw new KuloHttpError(404, "check_back_not_found", "单次复查任务不存在。");
  const goal = cont.goals[cb.goalId];
  const ok = goal ? canCallerMutateGoalInDocs(st, asst, grants, caller, goal, cb.topicId) : canControlScheduleTarget(st, caller, { topicId: cb.topicId });
  if (!ok) throw scheduleAuthorityDenied("当前会话无权控制该单次复查任务。");
  return controlCheckBackInDoc(cont, input);
}

