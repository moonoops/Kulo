import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import { defineDoc, type Harness, type JsonObject, type Tx } from "@earendil-works/pi-durable";
import type { AssistantQuietHours, AssistantWatchRule, OngoingTaskAction, TicketRecord } from "@kulo/protocol";
import { computeQuietHoursEndAfter, isWithinQuietHours } from "./assistant-proactive.js";
import { computeWatchRuleVersion } from "./assistant-matter.js";
import { AssistantDoc, ensureAssistantState, isAssistantAppActive } from "./assistant-state.js";
import { KuloHttpError } from "./core/errors.js";
import { compact, isRecord } from "./core/validation.js";
import { planError, reasonText, sourceEnabled, watchSources } from "./ongoing-plan.js";
import {
  admitProactiveDeliveryInTx, allocateProactiveGenerationInTx, computeProactiveAuthEpoch,
  ensureProactiveDeliveryState, ProactiveDeliveryDoc, settleProactiveDeliveryInTx, type ProactiveDeliveryRecord,
} from "./proactive-delivery.js";
import { KuloMainCheckinsDoc, type StoredCheckin } from "./recurring-calendar.js";
import { canInspectScheduleTarget, computeScheduleTargetAuthEpoch, type ScheduleCaller } from "./schedule-authority.js";
import { isTicketUnfinished, KuloStateDoc, type KuloDurableState } from "./state.js";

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
  revision: number; generation: number; dueAt: number; stopCondition: string; deliveryTarget: string;
  status: CheckBackStatus; claimedBy?: CheckBackClaimant; claimedAt?: number; lastOutcome?: string;
  archived?: boolean; pauseReason?: string; pausedUntil?: number; createdAt: number; updatedAt: number;
}

export interface WorkContinuityDurableState {
  revision: number; goals: Record<string, GoalRecord>; decisionBases: Record<string, DecisionBasisRecord>;
  commitments: Record<string, WorkCommitmentRecord>; checkBacks: Record<string, CheckBackRecord>;
}

const MAX_CHECKPOINTS_PER_GOAL = 32, MAX_CHECKPOINT_SUMMARY_CHARS = 1_000, MAX_TERMINAL_RECORDS = 160;
const BARE_HOST_PATH_RE = /(?:^|[\s"'`(])(?:file:\/\/|\/(?:Users|home|private|var|tmp|etc|opt|srv)\/[^\s"'`)]+|[A-Za-z]:\\[^\s"'`)]+)/i;

export const WorkContinuityDoc = defineDoc<WorkContinuityDurableState & JsonObject>({
  kind: "kulo.work_continuity", version: 1, scope: "session",
  initial: () => ({ revision: 0, goals: {}, decisionBases: {}, commitments: {}, checkBacks: {} }) as unknown as WorkContinuityDurableState & JsonObject,
  checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 16,
});

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const uid = (prefix: string) => `${prefix}-${randomUUID().replaceAll("-", "").slice(0, 10)}`;
const reqText = (raw: string | undefined, field: string, max = 2_000): string => {
  const v = typeof raw === "string" ? raw.trim() : "";
  if (!v) throw new KuloHttpError(400, "invalid_work_continuity", `${field} 不能为空。`);
  return v.slice(0, max);
};
const cleanRefs = (refs: readonly string[] | undefined): string[] =>
  Array.isArray(refs) ? [...new Set(refs.map((r) => (typeof r === "string" ? r.trim() : "")).filter(Boolean))] : [];

export function ensureWorkContinuityState(doc: WorkContinuityDurableState): void {
  if (typeof doc.revision !== "number" || !Number.isFinite(doc.revision)) doc.revision = 0;
  if (!isRecord(doc.goals)) doc.goals = {};
  if (!isRecord(doc.decisionBases)) doc.decisionBases = {};
  if (!isRecord(doc.commitments)) doc.commitments = {};
  if (!isRecord(doc.checkBacks)) doc.checkBacks = {};
}
function validateCheckpoint(cp: { id?: string; summary: string; assetId?: string; at: number }): GoalCheckpoint {
  const summary = reqText(cp.summary, "checkpoint.summary", MAX_CHECKPOINT_SUMMARY_CHARS + 1);
  if (summary.length > MAX_CHECKPOINT_SUMMARY_CHARS) throw new KuloHttpError(400, "checkpoint_too_long", "长产物请存入托管 Asset Store 并仅在检查点保存 assetId 引用。");
  if (BARE_HOST_PATH_RE.test(summary)) throw new KuloHttpError(400, "bare_path_forbidden", "Goal 检查点摘要严禁暴露裸文件系统路径。");
  let assetId: string | undefined;
  if (cp.assetId !== undefined) {
    const raw = cp.assetId.trim();
    if (!raw || /[\\/~\0]|\.\.|^file:/i.test(raw)) throw new KuloHttpError(400, "bare_path_forbidden", "检查点长产物仅允许托管 assetId 引用，严禁传入裸文件系统路径。");
    assetId = raw.slice(0, 128);
  }
  return compact({ id: cp.id?.trim() || uid("cp"), summary, assetId, at: cp.at });
}
function pruneTerminalMap<T extends { id: string; updatedAt: number }>(map: Record<string, T>, isTerminal: (item: T) => boolean): void {
  const all = Object.values(map);
  if (all.length > MAX_TERMINAL_RECORDS) all.filter(isTerminal).sort((a, b) => a.updatedAt - b.updatedAt).slice(0, all.length - MAX_TERMINAL_RECORDS).forEach((item) => delete map[item.id]);
}

export interface CreateGoalInput {
  id?: string; topicId: string; conversationId: number; projectId?: string | null;
  userWords: string; assistantDistillation: string; owner?: string; supervisors?: readonly string[];
  acceptanceCriteria?: ReadonlyArray<GoalAcceptanceCriterion>; stopCondition: string; deliveryTarget: string;
  monitoringSignal?: string; researchOutputFingerprint?: string;
  checkpoints?: ReadonlyArray<{ id?: string; summary: string; assetId?: string; at?: number }>;
  status?: GoalStatus; authEpoch?: string; now?: number;
}

export async function createGoalInTx(tx: Tx, input: CreateGoalInput): Promise<GoalRecord> {
  const [doc, stateDoc, asstDoc] = await Promise.all([tx.doc(WorkContinuityDoc), tx.doc(KuloStateDoc), tx.doc(AssistantDoc)]);
  ensureWorkContinuityState(doc);
  const now = input.now ?? Date.now(), id = input.id?.trim() || uid("goal");
  const topicId = reqText(input.topicId, "topicId", 128), owner = reqText(input.owner ?? "kulo", "owner", 128);
  const checkpoints = (input.checkpoints ?? []).map((cp) => validateCheckpoint({ ...cp, at: cp.at ?? now })).slice(-MAX_CHECKPOINTS_PER_GOAL);
  const authEpoch = input.authEpoch?.trim() || computeScheduleTargetAuthEpoch(stateDoc, asstDoc, { topicId, callerId: owner }, [topicId]);
  const record = compact({
    id, topicId, conversationId: input.conversationId, ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
    userWords: reqText(input.userWords, "userWords", 4_000), assistantDistillation: reqText(input.assistantDistillation, "assistantDistillation", 2_000),
    owner, supervisors: cleanRefs(input.supervisors),
    acceptanceCriteria: (input.acceptanceCriteria ?? []).map((c) => ({
      id: reqText(c.id, "criterion.id", 128), description: reqText(c.description, "criterion.description", 500), required: Boolean(c.required),
    })),
    stopCondition: reqText(input.stopCondition, "stopCondition", 500), deliveryTarget: reqText(input.deliveryTarget, "deliveryTarget", 256),
    monitoringSignal: input.monitoringSignal?.trim() || undefined, researchOutputFingerprint: input.researchOutputFingerprint?.trim() || undefined,
    checkpoints, status: (input.status ?? "active") as GoalStatus, revision: 1, generation: 1, authEpoch, consecutiveNoProgress: 0, createdAt: now, updatedAt: now,
  });
  doc.goals[id] = record; doc.revision++;
  pruneTerminalMap(doc.goals, (g) => g.status === "completed" || g.status === "cancelled");
  return clone(record);
}

export async function appendGoalCheckpointInTx(
  tx: Tx, input: { goalId: string; id?: string; summary: string; assetId?: string; madeProgress?: boolean; researchOutputFingerprint?: string; status?: GoalStatus; now?: number },
): Promise<GoalRecord> {
  const doc = await tx.doc(WorkContinuityDoc);
  ensureWorkContinuityState(doc);
  const goal = doc.goals[input.goalId];
  if (!goal) throw new KuloHttpError(404, "goal_not_found", "目标记录不存在。");
  const now = input.now ?? Date.now();
  goal.checkpoints = [...goal.checkpoints, validateCheckpoint({ id: input.id, summary: input.summary, assetId: input.assetId, at: now })].slice(-MAX_CHECKPOINTS_PER_GOAL);
  goal.consecutiveNoProgress = input.madeProgress === false ? goal.consecutiveNoProgress + 1 : 0;
  if (input.researchOutputFingerprint !== undefined) goal.researchOutputFingerprint = input.researchOutputFingerprint.trim() || undefined;
  if (input.status) goal.status = input.status;
  goal.revision++; goal.updatedAt = now; doc.revision++;
  return clone(goal);
}

export async function updateGoalStatusInTx(
  tx: Tx, input: { goalId: string; status: GoalStatus; bumpGeneration?: boolean; authEpoch?: string; now?: number },
): Promise<GoalRecord> {
  const doc = await tx.doc(WorkContinuityDoc); ensureWorkContinuityState(doc);
  const goal = doc.goals[input.goalId];
  if (!goal) throw new KuloHttpError(404, "goal_not_found", "目标记录不存在。");
  const now = input.now ?? Date.now();
  goal.status = input.status; goal.revision++;
  if (input.bumpGeneration || input.status === "cancelled") goal.generation++;
  if (input.authEpoch) goal.authEpoch = input.authEpoch;
  if (input.status === "cancelled") {
    for (const cb of Object.values(doc.checkBacks)) if (cb.goalId === goal.id && (cb.status === "pending" || cb.status === "paused")) {
      cb.status = "cancelled"; delete cb.pauseReason; delete cb.pausedUntil; cb.generation++; cb.revision++; cb.updatedAt = now;
    }
  }
  goal.updatedAt = now; doc.revision++;
  return clone(goal);
}

export interface RecordDecisionBasisInput {
  id?: string; goalId?: string; topicId: string; conversationId: number;
  claim: string; assumptions?: readonly string[]; evidenceRefs?: readonly string[];
  sourceWatermarks?: Record<string, string>; status?: DecisionBasisStatus; revisedBy?: string; now?: number;
}

export async function recordDecisionBasisInTx(tx: Tx, input: RecordDecisionBasisInput): Promise<DecisionBasisRecord> {
  const doc = await tx.doc(WorkContinuityDoc);
  ensureWorkContinuityState(doc);
  const now = input.now ?? Date.now(), id = input.id?.trim() || uid("basis");
  const watermarks = input.sourceWatermarks ? Object.fromEntries(Object.entries(input.sourceWatermarks).filter(([, v]) => typeof v === "string" && v.length > 0)) : undefined;
  const record: DecisionBasisRecord = compact({
    id, goalId: input.goalId?.trim() || undefined, topicId: reqText(input.topicId, "topicId", 128),
    conversationId: input.conversationId, claim: reqText(input.claim, "claim", 2_000),
    assumptions: cleanRefs(input.assumptions), evidenceRefs: cleanRefs(input.evidenceRefs),
    sourceWatermarks: watermarks && Object.keys(watermarks).length ? watermarks : undefined,
    status: input.status ?? "active", revisedBy: input.revisedBy?.trim() || undefined, createdAt: now, updatedAt: now,
  });
  doc.decisionBases[id] = record; doc.revision++;
  pruneTerminalMap(doc.decisionBases, (b) => b.status === "revised");
  return clone(record);
}

export async function reviewDecisionBasisInTx(
  tx: Tx, input: { id: string; status: "challenged" | "revised"; revisedBy?: string; replacement?: Omit<RecordDecisionBasisInput, "topicId" | "conversationId" | "goalId">; now?: number },
): Promise<{ previous: DecisionBasisRecord; replacement?: DecisionBasisRecord }> {
  const doc = await tx.doc(WorkContinuityDoc); ensureWorkContinuityState(doc);
  const cur = doc.decisionBases[input.id];
  if (!cur) throw new KuloHttpError(404, "decision_basis_not_found", "决定依据不存在。");
  const now = input.now ?? Date.now();
  const replacement = input.status === "revised" && input.replacement
    ? await recordDecisionBasisInTx(tx, { ...input.replacement, goalId: cur.goalId, topicId: cur.topicId, conversationId: cur.conversationId, now }) : undefined;
  cur.status = input.status;
  if (replacement?.id || input.revisedBy?.trim()) cur.revisedBy = replacement?.id ?? input.revisedBy!.trim();
  cur.updatedAt = now; doc.revision++;
  return compact({ previous: clone(cur), replacement });
}
export const isCommitmentOwed = (c: Pick<WorkCommitmentRecord, "status">): boolean => c.status === "owed" || c.status === "deferred";
export interface RecordWorkCommitmentInput {
  id?: string; goalId?: string; topicId: string; conversationId: number; projectId?: string | null;
  actor: WorkCommitmentActor; summary: string; epistemic: WorkCommitmentEpistemic;
  evidenceRefs?: readonly string[]; recordedAt?: number; dueAt?: number; status?: WorkCommitmentStatus; deliveryRecordKey?: string; now?: number;
}
export async function recordWorkCommitmentInTx(tx: Tx, input: RecordWorkCommitmentInput): Promise<WorkCommitmentRecord> {
  const doc = await tx.doc(WorkContinuityDoc); ensureWorkContinuityState(doc);
  const evidenceRefs = cleanRefs(input.evidenceRefs);
  if (input.epistemic === "inferred" && (!evidenceRefs.length || typeof input.recordedAt !== "number" || !Number.isFinite(input.recordedAt) || input.recordedAt <= 0)) {
    throw new KuloHttpError(400, "invalid_inferred_commitment", "推断承诺（inferred）必须携带非空 evidenceRefs 与有效的 recordedAt。");
  }
  const now = input.now ?? Date.now(), id = input.id?.trim() || uid("commit");
  const recordedAt = typeof input.recordedAt === "number" && Number.isFinite(input.recordedAt) && input.recordedAt > 0 ? input.recordedAt : now;
  const record: WorkCommitmentRecord = compact({
    id, goalId: input.goalId?.trim() || undefined, topicId: reqText(input.topicId, "topicId", 128),
    conversationId: input.conversationId, ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
    actor: input.actor, summary: reqText(input.summary, "summary", 1_000), epistemic: input.epistemic,
    evidenceRefs, recordedAt, dueAt: input.dueAt, status: input.status ?? "owed", deliveryRecordKey: input.deliveryRecordKey?.trim() || undefined, updatedAt: now,
  });
  doc.commitments[id] = record; doc.revision++;
  pruneTerminalMap(doc.commitments, (c) => c.status === "fulfilled" || c.status === "cancelled");
  return clone(record);
}

export async function settleWorkCommitmentInTx(
  tx: Tx, input: { id: string; status: WorkCommitmentStatus; publicationRef?: string; outcomeReason?: string; now?: number },
): Promise<WorkCommitmentRecord> {
  const doc = await tx.doc(WorkContinuityDoc);
  ensureWorkContinuityState(doc);
  const rec = doc.commitments[input.id];
  if (!rec) throw new KuloHttpError(404, "commitment_not_found", "承诺记录不存在。");
  const now = input.now ?? Date.now();
  rec.status = input.status; rec.updatedAt = now;
  if (rec.deliveryRecordKey) {
    if (input.status === "fulfilled" || input.status === "cancelled") {
      const ok = input.status === "fulfilled";
      await settleProactiveDeliveryInTx(tx, rec.deliveryRecordKey, {
        reviewOutcome: ok ? "publish_requested" : "cancelled", disposition: ok ? "deliver" : "record",
        deliveryStatus: ok ? "published" : "none", publicationRef: ok ? input.publicationRef : undefined,
        outcomeReason: input.outcomeReason ?? (ok ? "commitment_fulfilled" : "commitment_cancelled"), now,
      });
    } else {
      const deliveryDoc = await tx.doc(ProactiveDeliveryDoc); ensureProactiveDeliveryState(deliveryDoc);
      const linked = deliveryDoc.records[rec.deliveryRecordKey];
      if (linked && linked.reviewOutcome !== "cancelled" && linked.deliveryStatus !== "published") { linked.deliveryStatus = input.status; linked.updatedAt = now; }
    }
  }
  doc.revision++;
  return clone(rec);
}

export interface SettleFiniteWatchHitInput {
  ruleId: string; now: number; wakeId?: string; goalId?: string;
  topicId?: string; conversationId?: number; projectId?: string | null;
  situationId?: string; situationKey?: string; sourceApp?: string; sourceLabel?: string;
  title: string; summary: string; evidenceRefs?: readonly string[]; sourceEventIds?: readonly string[];
  isCritical?: boolean; quietHours?: AssistantQuietHours;
}
export type SettleFiniteWatchHitResult =
  | { settled: true; quietDeferred: boolean; quietEndsAt?: number; rule: AssistantWatchRule; commitment: WorkCommitmentRecord; delivery: ProactiveDeliveryRecord }
  | { settled: false; reason: "rule_not_found" | "rule_inactive" | "already_triggered" | "not_finite_watch" };

export async function settleFiniteWatchHitInTx(tx: Tx, input: SettleFiniteWatchHitInput): Promise<SettleFiniteWatchHitResult> {
  const [asstDoc, stateDoc] = await Promise.all([tx.doc(AssistantDoc), tx.doc(KuloStateDoc)]);
  ensureAssistantState(asstDoc);
  const rule = asstDoc.watchRules?.find((r) => r.id === input.ruleId);
  if (!rule) return { settled: false, reason: "rule_not_found" };
  if (rule.status === "triggered") return { settled: false, reason: "already_triggered" };
  if (rule.status !== "active" || rule.plan?.cancelledAt || rule.plan?.pauseReason) return { settled: false, reason: "rule_inactive" };
  if (rule.mode !== "once" && !(rule.expiresAt !== undefined && input.now >= rule.expiresAt)) return { settled: false, reason: "not_finite_watch" };

  if (input.situationId) {
    rule.plan ??= { revision: 1 }; rule.plan.lastSituationId = input.situationId;
    delete rule.plan.lastWake; delete rule.plan.stopRequestedAt;
  }
  Object.assign(rule, { status: "triggered" as const, lastTriggeredAt: input.now, triggerCount: (rule.triggerCount ?? 0) + 1, updatedAt: input.now });
  asstDoc.revision++;

  const topicId = input.topicId ?? rule.targetTopicId ?? "root", topic = stateDoc.topics?.[topicId];
  const conversationId = input.conversationId ?? topic?.conversationId ?? 1, qh = input.quietHours ?? asstDoc.quietHours;
  const quietDeferred = !input.isCritical && qh?.allowWatchRules !== true && isWithinQuietHours(qh, input.now);
  const quietEndsAt = quietDeferred ? (computeQuietHoursEndAfter(qh, input.now) ?? undefined) : undefined;
  const wakeId = input.wakeId?.trim() || `watch-hit:${rule.id}`, generation = await allocateProactiveGenerationInTx(tx, wakeId, topicId);
  const sourceApp = input.sourceApp ?? watchSources(rule)[0] ?? "assistant", sitKey = input.situationKey ?? `watch:${rule.id}`;
  const delivery = await admitProactiveDeliveryInTx(tx, {
    wakeId, target: topicId, conversationId, generation, track: "requested",
    situationId: input.situationId ?? sitKey, situationKey: sitKey, sourceApp, sourceLabel: input.sourceLabel ?? rule.label,
    title: reqText(input.title, "title", 200), summary: reqText(input.summary, "summary", 1_000),
    isCritical: input.isCritical, preExistingOwed: true, matterObligationPreserved: true,
    ruleIds: [rule.id], sourceEventIds: input.sourceEventIds ? [...input.sourceEventIds] : undefined,
    requestId: `kulo:watch-hit:${wakeId}:${generation}`,
    reviewOutcome: quietDeferred ? "prepared" : "pending", disposition: "deliver",
    deliveryStatus: quietDeferred ? "deferred" : "owed", outcomeReason: quietDeferred ? "quiet_hours_deferred" : undefined,
    createdAt: input.now, updatedAt: input.now,
  });
  const commitment = await recordWorkCommitmentInTx(tx, {
    goalId: input.goalId, topicId, conversationId, projectId: input.projectId !== undefined ? input.projectId : (topic?.projectId ?? undefined),
    actor: "kulo", summary: input.summary, epistemic: "confirmed",
    evidenceRefs: input.evidenceRefs?.length ? input.evidenceRefs : [`watch:${rule.id}`],
    recordedAt: input.now, dueAt: quietEndsAt, status: quietDeferred ? "deferred" : "owed", deliveryRecordKey: delivery.key, now: input.now,
  });
  return { settled: true, quietDeferred, quietEndsAt, rule: clone(rule), commitment, delivery: clone(delivery) };
}

export async function drainDeferredQuietHoursObligationsInTx(
  tx: Tx, input: { now: number; quietHours?: AssistantQuietHours; topicId?: string },
): Promise<{ stillQuiet: boolean; drained: Array<{ commitment: WorkCommitmentRecord; delivery?: ProactiveDeliveryRecord }>; cancelledIds: string[] }> {
  const [doc, asstDoc, stateDoc, deliveryDoc] = await Promise.all([
    tx.doc(WorkContinuityDoc), tx.doc(AssistantDoc), tx.doc(KuloStateDoc), tx.doc(ProactiveDeliveryDoc),
  ]);
  ensureWorkContinuityState(doc); ensureAssistantState(asstDoc); ensureProactiveDeliveryState(deliveryDoc);
  const qh = input.quietHours ?? asstDoc.quietHours;
  if (qh?.allowWatchRules !== true && isWithinQuietHours(qh, input.now)) return { stillQuiet: true, drained: [], cancelledIds: [] };

  const drained: Array<{ commitment: WorkCommitmentRecord; delivery?: ProactiveDeliveryRecord }> = [], cancelledIds: string[] = [];
  let dirty = false;
  for (const c of Object.values(doc.commitments)) {
    if (c.status !== "deferred" || c.actor !== "kulo" || (input.topicId && c.topicId !== input.topicId) || (c.dueAt !== undefined && c.dueAt > input.now)) continue;
    const linked = c.deliveryRecordKey ? deliveryDoc.records[c.deliveryRecordKey] : undefined, topic = stateDoc.topics?.[c.topicId];
    const srcOff = linked && linked.sourceApp !== "assistant"
      && (linked.sourceApp.includes(":") ? !isAssistantAppActive(asstDoc, linked.sourceApp) : !sourceEnabled(asstDoc, linked.sourceApp));
    const goalCancelled = Boolean(c.goalId && doc.goals[c.goalId]?.status === "cancelled");
    const revoked = Boolean(
      goalCancelled || (topic && (topic.deletedAt !== undefined || topic.archivedFromRoot || topic.archived || Number(topic.conversationId) !== c.conversationId))
      || linked?.reviewOutcome === "cancelled" || srcOff
      || linked?.ruleIds.some((rid) => {
        const r = asstDoc.watchRules?.find((x) => x.id === rid);
        return !r || Boolean(r.plan?.cancelledAt || r.plan?.pauseReason) || Boolean(linked.ruleVersions?.[rid] && computeWatchRuleVersion(r) !== linked.ruleVersions[rid]);
      })
      || (linked?.authEpoch && linked.authEpoch !== computeProactiveAuthEpoch(asstDoc, stateDoc, c.topicId, linked.sourceApp)),
    );
    if (revoked) {
      Object.assign(c, { status: "cancelled" as const, updatedAt: input.now });
      if (linked && linked.reviewOutcome !== "cancelled") await settleProactiveDeliveryInTx(tx, linked.key, { reviewOutcome: "cancelled", disposition: "record", deliveryStatus: "none", outcomeReason: "deferred_obligation_revoked", now: input.now });
      cancelledIds.push(c.id); dirty = true; continue;
    }
    Object.assign(c, { status: "owed" as const, updatedAt: input.now });
    if (linked && linked.deliveryStatus !== "published") {
      Object.assign(linked, { deliveryStatus: "owed" as const, reviewOutcome: "pending" as const, outcomeReason: "quiet_hours_resumed", updatedAt: input.now });
    }
    drained.push(compact({ commitment: clone(c), delivery: linked ? clone(linked) : undefined }));
    dirty = true;
  }
  if (dirty) doc.revision++;
  return { stillQuiet: false, drained, cancelledIds };
}

export interface ScheduleCheckBackInput {
  id?: string; goalId: string; topicId: string; conversationId: number;
  title: string; dueAt: number; stopCondition: string; deliveryTarget: string; now?: number;
}

export async function scheduleCheckBackInTx(tx: Tx, input: ScheduleCheckBackInput): Promise<CheckBackRecord> {
  const doc = await tx.doc(WorkContinuityDoc); ensureWorkContinuityState(doc);
  const now = input.now ?? Date.now(), id = input.id?.trim() || uid("cb");
  if (typeof input.dueAt !== "number" || !Number.isFinite(input.dueAt) || input.dueAt <= 0) throw planError("请选择有效的复查时间。");
  const record: CheckBackRecord = {
    id, goalId: reqText(input.goalId, "goalId", 128), topicId: reqText(input.topicId, "topicId", 128),
    conversationId: input.conversationId, title: reqText(input.title, "title", 200),
    revision: 1, generation: 1, dueAt: input.dueAt, stopCondition: reqText(input.stopCondition, "stopCondition", 500),
    deliveryTarget: reqText(input.deliveryTarget, "deliveryTarget", 256), status: "pending", createdAt: now, updatedAt: now,
  };
  doc.checkBacks[id] = record; doc.revision++;
  pruneTerminalMap(doc.checkBacks, (cb) => cb.status === "completed" || cb.status === "cancelled");
  return clone(record);
}
export async function rescheduleCheckBackInTx(tx: Tx, input: { id: string; dueAt: number; now?: number }): Promise<CheckBackRecord> {
  const doc = await tx.doc(WorkContinuityDoc); ensureWorkContinuityState(doc);
  const cb = doc.checkBacks[input.id];
  if (!cb) throw new KuloHttpError(404, "check_back_not_found", "单次复查任务不存在。");
  const now = input.now ?? Date.now();
  if (cb.status !== "pending" && cb.status !== "paused") throw planError("当前单次复查状态不可改期。");
  if (typeof input.dueAt !== "number" || !Number.isFinite(input.dueAt) || input.dueAt <= now) throw planError("请选择未来的执行时间。");
  Object.assign(cb, { dueAt: input.dueAt, status: "pending" as const, updatedAt: now });
  delete cb.pauseReason; delete cb.pausedUntil;
  cb.revision++; cb.generation++; doc.revision++;
  return clone(cb);
}
export async function controlCheckBackInTx(
  tx: Tx, input: { id: string; action: Extract<OngoingTaskAction, "pause" | "resume" | "cancel" | "archive" | "restore" | "reschedule">; at?: number; pauseReason?: string; now?: number },
): Promise<CheckBackRecord> {
  const doc = await tx.doc(WorkContinuityDoc); ensureWorkContinuityState(doc);
  const cb = doc.checkBacks[input.id];
  if (!cb) throw new KuloHttpError(404, "check_back_not_found", "单次复查任务不存在。");
  const now = input.now ?? Date.now();
  if (input.action === "reschedule") return rescheduleCheckBackInTx(tx, { id: input.id, dueAt: input.at ?? 0, now });
  if (input.action === "archive" || input.action === "restore") {
    if (input.action === "archive") cb.archived = true; else delete cb.archived;
    cb.revision++; cb.updatedAt = now; doc.revision++;
    return clone(cb);
  }
  if (input.action === "cancel") {
    if (cb.status === "completed" || cb.status === "cancelled") throw planError("单次复查已结束。");
    cb.status = "cancelled"; delete cb.pauseReason; delete cb.pausedUntil;
  } else if (input.action === "pause") {
    if (cb.status === "completed" || cb.status === "cancelled" || (cb.status === "claimed" && !input.pauseReason)) throw planError("当前单次复查无法暂停。");
    cb.status = "paused"; cb.pauseReason = input.pauseReason ?? reasonText.owner_paused; delete cb.pausedUntil;
  } else {
    if (cb.status !== "paused") throw planError("仅已暂停的单次复查可恢复。");
    const resumeDue = input.at ?? cb.dueAt;
    if (resumeDue <= now) throw planError("请选择未来的执行时间。");
    cb.dueAt = resumeDue; cb.status = "pending"; delete cb.pauseReason; delete cb.pausedUntil;
  }
  cb.revision++; cb.generation++; cb.updatedAt = now; doc.revision++;
  return clone(cb);
}
export type ClaimCheckBackResult =
  | { claimed: true; record: CheckBackRecord }
  | { claimed: false; reason: "not_found" | "already_claimed" | "cancelled" | "paused" | "completed" | "stale_generation"; record?: CheckBackRecord };
export async function claimCheckBackInTx(
  tx: Tx, input: { id: string; expectedGeneration: number; claimant: CheckBackClaimant; now: number },
): Promise<ClaimCheckBackResult> {
  const [doc, stateDoc] = await Promise.all([tx.doc(WorkContinuityDoc), tx.doc(KuloStateDoc)]);
  ensureWorkContinuityState(doc);
  const cb = doc.checkBacks[input.id];
  if (!cb) return { claimed: false, reason: "not_found" };
  const topic = stateDoc.topics?.[cb.topicId];
  if (doc.goals[cb.goalId]?.status === "cancelled" || (topic && (topic.deletedAt !== undefined || topic.archivedFromRoot))) {
    if (cb.status === "pending" || cb.status === "paused") { cb.status = "cancelled"; cb.generation++; cb.revision++; cb.updatedAt = input.now; doc.revision++; }
    return { claimed: false, reason: "cancelled", record: clone(cb) };
  }
  if (cb.status === "pending" && cb.generation === input.expectedGeneration) {
    Object.assign(cb, { status: "claimed" as const, claimedBy: input.claimant, claimedAt: input.now, updatedAt: input.now });
    cb.generation++; cb.revision++; doc.revision++;
    return { claimed: true, record: clone(cb) };
  }
  if (cb.status === "claimed") return { claimed: false, reason: "already_claimed", record: clone(cb) };
  if (cb.status === "cancelled") return { claimed: false, reason: "cancelled", record: clone(cb) };
  if (cb.status === "paused") return { claimed: false, reason: "paused", record: clone(cb) };
  if (cb.status === "completed") return { claimed: false, reason: cb.claimedBy && cb.generation === input.expectedGeneration + 1 ? "already_claimed" : "completed", record: clone(cb) };
  return { claimed: false, reason: "stale_generation", record: clone(cb) };
}
export const claimCheckBack = (
  harness: Harness, input: { id: string; expectedGeneration: number; claimant: CheckBackClaimant; now: number }, ctx: Context = BG,
) => harness.commit((tx) => claimCheckBackInTx(tx, input), ctx);
export async function completeCheckBackInTx(
  tx: Tx, input: { id: string; expectedGeneration: number; outcome?: string; now?: number },
): Promise<CheckBackRecord | null> {
  const doc = await tx.doc(WorkContinuityDoc); ensureWorkContinuityState(doc);
  const cb = doc.checkBacks[input.id];
  if (!cb || cb.status !== "claimed" || cb.generation !== input.expectedGeneration) return null;
  Object.assign(cb, { status: "completed" as const, lastOutcome: input.outcome?.trim() || "已完成单次复查", updatedAt: input.now ?? Date.now() });
  cb.revision++; doc.revision++;
  return clone(cb);
}
export async function recoverCheckBacksInTx(tx: Tx, now: number): Promise<{ due: CheckBackRecord[]; upcoming: CheckBackRecord[] }> {
  const [doc, stateDoc] = await Promise.all([tx.doc(WorkContinuityDoc), tx.doc(KuloStateDoc)]);
  ensureWorkContinuityState(doc);
  const hasTopics = Boolean(stateDoc.topics && Object.keys(stateDoc.topics).length > 0), due: CheckBackRecord[] = [], upcoming: CheckBackRecord[] = [];
  for (const cb of Object.values(doc.checkBacks)) {
    if (cb.status !== "pending" || (hasTopics && stateDoc.topics?.[cb.topicId]?.deletedAt !== undefined)) continue;
    (cb.dueAt <= now ? due : upcoming).push(clone(cb));
  }
  due.sort((a, b) => a.dueAt - b.dueAt); upcoming.sort((a, b) => a.dueAt - b.dueAt);
  return { due, upcoming };
}
export const collectDueCheckBacksInTx = async (tx: Tx, now: number): Promise<CheckBackRecord[]> => (await recoverCheckBacksInTx(tx, now)).due;

export interface AgendaSummaryItem {
  kind: "goal" | "commitment" | "check_back" | "checkin" | "watch" | "ticket";
  id: string; topicId: string; title: string; status: string; dueAt?: number; owner?: string;
}
export interface AuthorizedAgendaView {
  goals: GoalRecord[]; commitments: WorkCommitmentRecord[]; checkBacks: CheckBackRecord[];
  checkins: StoredCheckin[]; watchRules: AssistantWatchRule[]; tickets: TicketRecord[]; items: AgendaSummaryItem[];
}
export interface QueryAuthorizedAgendaOptions { now?: number; includeCompleted?: boolean; projectId?: string | null }

const resolveRecordTopicId = (state: Readonly<KuloDurableState>, topicId: string | undefined, cid?: number): string =>
  (cid !== undefined && cid > 0 ? state.conversationToTopic?.[String(cid)] : undefined) || topicId?.trim() || "root";

export async function queryAuthorizedAgendaInTx(
  tx: Tx, callerOrInput: ScheduleCaller | ({ caller: ScheduleCaller } & QueryAuthorizedAgendaOptions), opts?: QueryAuthorizedAgendaOptions,
): Promise<AuthorizedAgendaView> {
  const caller = "caller" in callerOrInput ? callerOrInput.caller : callerOrInput;
  const options: QueryAuthorizedAgendaOptions = "caller" in callerOrInput ? callerOrInput : (opts ?? {});
  const includeDone = options.includeCompleted === true;
  const [continuity, stateDoc, asstDoc, checkinsDoc] = await Promise.all([
    tx.doc(WorkContinuityDoc), tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(KuloMainCheckinsDoc),
  ]);
  ensureWorkContinuityState(continuity);
  const canRead = (tid: string | undefined, cid?: number) => {
    const mapped = cid !== undefined && cid > 0 ? stateDoc.conversationToTopic?.[String(cid)] : undefined, explicit = tid?.trim();
    if (explicit && mapped && explicit !== mapped) return false;
    return canInspectScheduleTarget(stateDoc, caller, { topicId: mapped || explicit || "root" });
  };
  const matchProj = (pid?: string | null) => options.projectId === undefined || (pid ?? null) === options.projectId;
  const goals = Object.values(continuity.goals).filter((g) => (includeDone || (g.status !== "completed" && g.status !== "cancelled")) && matchProj(g.projectId) && canRead(g.topicId, g.conversationId)).map(clone);
  const commitments = Object.values(continuity.commitments).filter((c) => (includeDone || isCommitmentOwed(c)) && matchProj(c.projectId) && canRead(c.topicId, c.conversationId)).map(clone);
  const checkBacks = Object.values(continuity.checkBacks).filter((cb) => (includeDone || (cb.status !== "completed" && cb.status !== "cancelled")) && canRead(cb.topicId, cb.conversationId)).map(clone);
  const checkins = Object.values(checkinsDoc.checkins ?? {}).filter((c) => (includeDone || (!c.plan?.cancelledAt && !c.work?.completed)) && canRead(c.topicId, c.boundConversationId)).map((c) => (c.domain === "health" ? { ...clone(c), title: "健康检查" } : clone(c)));
  const watchRules = (asstDoc.watchRules ?? []).filter((w) => (includeDone || (!w.plan?.cancelledAt && (w.status === "active" || w.status === "paused"))) && canRead(w.targetTopicId || "root")).map((w) => (watchSources(w).includes("apple-health") ? { ...clone(w), label: "健康关注" } : clone(w)));
  const tickets = Object.values(stateDoc.tickets ?? {}).filter((t) => (includeDone || isTicketUnfinished(t) || Boolean(t.schedule && !t.schedule.deletedAt && !t.schedule.plan?.cancelledAt)) && matchProj(t.projectId ?? t.originProjectId) && canRead(t.originTopicId, t.originConversationId)).map(clone);
  const items: AgendaSummaryItem[] = [
    ...goals.map((g) => compact({ kind: "goal" as const, id: g.id, topicId: g.topicId, title: g.assistantDistillation, status: g.status, owner: g.owner })),
    ...commitments.map((c) => compact({ kind: "commitment" as const, id: c.id, topicId: c.topicId, title: c.summary, status: c.status, dueAt: c.dueAt, owner: c.actor })),
    ...checkBacks.map((cb) => compact({ kind: "check_back" as const, id: cb.id, topicId: cb.topicId, title: cb.title, status: cb.status, dueAt: cb.dueAt })),
    ...checkins.map((c) => compact({ kind: "checkin" as const, id: c.id, topicId: c.topicId, title: c.title, status: c.enabled ? "active" : "paused", dueAt: c.nextRunAt ?? undefined })),
    ...watchRules.map((w) => compact({ kind: "watch" as const, id: w.id, topicId: w.targetTopicId ?? "root", title: w.label, status: w.status, dueAt: w.expiresAt })),
    ...tickets.map((t) => compact({ kind: "ticket" as const, id: t.id, topicId: resolveRecordTopicId(stateDoc, t.originTopicId, t.originConversationId), title: t.title, status: t.status, dueAt: t.schedule?.nextRunAt ?? undefined, owner: t.role })),
  ];
  return { goals, commitments, checkBacks, checkins, watchRules, tickets, items };
}
