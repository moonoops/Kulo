import { randomUUID } from "node:crypto";
import { defineDoc, type JsonObject } from "@earendil-works/pi-durable";
import type { TicketRecord } from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import { compact, isRecord } from "./core/validation.js";
import { scheduleAuthorityDenied, type WorkAuthorityGrant } from "./schedule-authority.js";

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
  evidenceRefs: string[]; recordedAt: number; dueAt?: number;
  status: WorkCommitmentStatus; deliveryRecordKey?: string; updatedAt: number;
}

export type CheckBackStatus = "pending" | "paused" | "claimed" | "completed" | "cancelled";
export type CheckBackClaimant = "timer" | "receipt";
export interface CheckBackRecord {
  id: string; goalId: string; topicId: string; conversationId: number; title: string;
  revision: number; generation: number; goalGeneration?: number; goalAuthEpoch?: string;
  dueAt: number; stopCondition: string; deliveryTarget: string;
  status: CheckBackStatus; claimedBy?: CheckBackClaimant; claimedAt?: number; lastOutcome?: string;
  archived?: boolean; pauseReason?: string; pausedUntil?: number; createdAt: number; updatedAt: number;
}

export interface WorkContinuityDurableState {
  revision: number; goals: Record<string, GoalRecord>; decisionBases: Record<string, DecisionBasisRecord>;
  commitments: Record<string, WorkCommitmentRecord>; checkBacks: Record<string, CheckBackRecord>;
}

export const MAX_CHECKPOINTS_PER_GOAL = 32, MAX_CHECKPOINT_SUMMARY_CHARS = 1_000, MAX_TERMINAL_RECORDS = 160;
const BARE_HOST_PATH_RE = /(?:^|[\s"'`(])(?:file:\/\/|\/(?:Users|home|private|var|tmp|etc|opt|srv)\/[^\s"'`)]+|[A-Za-z]:\\[^\s"'`)]+)/i;

export const WorkContinuityDoc = defineDoc<WorkContinuityDurableState & JsonObject>({
  kind: "kulo.work_continuity", version: 1, scope: "session",
  initial: () => ({ revision: 0, goals: {}, decisionBases: {}, commitments: {}, checkBacks: {} }) as unknown as WorkContinuityDurableState & JsonObject,
  checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 16,
});

export const continuityUid = (prefix: string) => `${prefix}-${randomUUID().replaceAll("-", "").slice(0, 10)}`;
export function reqContinuityText(raw: string | undefined, field: string, max = 2_000): string {
  const v = typeof raw === "string" ? raw.trim() : "";
  if (!v) throw new KuloHttpError(400, "invalid_work_continuity", `${field} 不能为空。`);
  return v.slice(0, max);
}
export const cleanContinuityRefs = (refs: readonly string[] | undefined): string[] =>
  Array.isArray(refs) ? [...new Set(refs.map((r) => (typeof r === "string" ? r.trim() : "")).filter(Boolean))] : [];

export function ensureWorkContinuityState(doc: WorkContinuityDurableState): void {
  if (typeof doc.revision !== "number" || !Number.isFinite(doc.revision)) doc.revision = 0;
  if (!isRecord(doc.goals)) doc.goals = {};
  if (!isRecord(doc.decisionBases)) doc.decisionBases = {};
  if (!isRecord(doc.commitments)) doc.commitments = {};
  if (!isRecord(doc.checkBacks)) doc.checkBacks = {};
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

export function applyGoalAuthorityGrantInDoc(
  doc: WorkContinuityDurableState,
  grant: Readonly<WorkAuthorityGrant>,
  now = grant.updatedAt,
): GoalRecord | null {
  const goal = resolveGoalInContinuityDoc(doc, grant.targetKey);
  if (!goal || grant.generation < goal.generation) return null;
  const generationAdvanced = grant.generation > goal.generation || grant.ownerId !== goal.owner;
  goal.owner = grant.ownerId;
  goal.supervisors = [...grant.supervisors];
  goal.generation = grant.generation;
  goal.authEpoch = grant.authEpoch;
  goal.revision++;
  goal.updatedAt = now;
  for (const cb of Object.values(doc.checkBacks)) {
    if (cb.goalId !== goal.id || (cb.status !== "pending" && cb.status !== "paused" && cb.status !== "claimed")) continue;
    if (generationAdvanced) {
      cb.status = "cancelled";
      delete cb.pauseReason;
      delete cb.pausedUntil;
      cb.lastOutcome = "stale_goal_generation";
      cb.generation++;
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
    id: g.id, topicId: g.topicId, conversationId: g.conversationId, projectId: g.projectId,
    userWords: dist, assistantDistillation: dist, owner: grant.ownerId, supervisors: [...grant.supervisors],
    acceptanceCriteria: g.acceptanceCriteria.map((c) => ({ ...c, description: safeText(c.description, 200) || "已脱敏验收项" })),
    stopCondition: safeText(g.stopCondition, 200) || "按授权目标执行", deliveryTarget: g.deliveryTarget,
    checkpoints: g.checkpoints.map((cp) => ({ id: cp.id, summary: safeText(cp.summary, 240), at: cp.at })).filter((cp) => Boolean(cp.summary)),
    status: g.status, revision: g.revision, generation: grant.generation, authEpoch: grant.authEpoch,
    consecutiveNoProgress: g.consecutiveNoProgress, createdAt: g.createdAt, updatedAt: g.updatedAt,
  });
}

export function projectCrossAgentTicketSummary(
  t: Readonly<TicketRecord>, safeText: (raw: string, max: number) => string,
): TicketRecord | null {
  const title = safeText(t.title, 120);
  if (!title) return null;
  const repSum = t.latestReport ? safeText(t.latestReport.summary, 240) : "";
  return compact({
    id: t.id, commandId: "", title, goal: safeText(t.goal, 200) || title,
    userSummary: t.userSummary ? (safeText(t.userSummary, 200) || undefined) : undefined,
    scope: "summary", role: t.role, status: t.status, envId: "", workspaceDir: "", workerConversationId: 0,
    runEpoch: t.runEpoch, createdAt: t.createdAt, updatedAt: t.updatedAt,
    originTopicId: t.originTopicId, originConversationId: t.originConversationId, projectId: t.projectId,
    latestReport: t.latestReport && repSum ? { state: t.latestReport.state, summary: repSum, at: t.latestReport.at } : undefined,
  }) as TicketRecord;
}
