import { randomUUID } from "node:crypto";
import { defineDoc, type JsonObject } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import type { AssistantQuietHours, AssistantWatchRule, OngoingTaskAction, TicketRecord } from "@kulo/protocol";
import type { AssistantDurableState } from "./assistant-state.js";
import { KuloHttpError } from "./core/errors.js";
import { compact, isRecord } from "./core/validation.js";
import { planError, reasonText } from "./ongoing-plan.js";
import type { StoredCheckin } from "./recurring-calendar.js";
import { computeWorkTargetAuthEpoch, scheduleAuthorityDenied, type WorkAuthorityGrant } from "./schedule-authority.js";
import type { KuloDurableState } from "./state.js";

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
  evidenceRefs?: readonly string[]; recordedAt?: number; dueAt?: number; status?: WorkCommitmentStatus; deliveryRecordKey?: string; now?: number;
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
const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export const WorkContinuityDoc = defineDoc<WorkContinuityDurableState & JsonObject>({
  kind: "kulo.work_continuity", version: 1, scope: "session",
  initial: () => ({
    revision: 0, checkBackSeq: 0, proactivePreferencesRevision: 0,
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

const parseHhMm = (s: string) => {
  const m = HHMM_RE.exec(s.trim());
  return m ? +m[1]! * 60 + +m[2]! : null;
};
function quietHoursPred(qh?: AssistantQuietHours): ((at: number) => boolean) | undefined {
  if (!qh?.enabled) return undefined;
  const s = parseHhMm(qh.start), e = parseHhMm(qh.end);
  if (s === null || e === null || s === e) return undefined;
  const base: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" };
  let fmt: Intl.DateTimeFormat;
  try { fmt = new Intl.DateTimeFormat("en-GB", { ...base, timeZone: qh.timezone?.trim() || undefined }); }
  catch (err) {
    if (!(err instanceof RangeError)) throw err;
    fmt = new Intl.DateTimeFormat("en-GB", base);
  }
  return (at) => {
    const p = fmt.formatToParts(at), cur = +p.find((x) => x.type === "hour")!.value * 60 + +p.find((x) => x.type === "minute")!.value;
    return s < e ? cur >= s && cur < e : cur >= s || cur < e;
  };
}
export const isWithinQuietHours = (qh: AssistantQuietHours | undefined, now = Date.now()) => quietHoursPred(qh)?.(now) ?? false;

export function computeQuietHoursEndAfter(qh: AssistantQuietHours | undefined, nowMs: number): number | null {
  const quiet = quietHoursPred(qh);
  if (!quiet?.(nowMs)) return null;
  let lo = nowMs, hi = (Math.floor(nowMs / 60_000) + 1) * 60_000;
  while (quiet(hi)) { lo = hi; hi += 60_000; }
  if (quiet(hi - 1)) return hi;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (quiet(mid)) lo = mid; else hi = mid;
  }
  return hi;
}

export function ensureWorkContinuityState(doc: WorkContinuityDurableState): void {
  if (typeof doc.revision !== "number" || !Number.isFinite(doc.revision)) doc.revision = 0;
  if (!isRecord(doc.goals)) doc.goals = {};
  if (!isRecord(doc.decisionBases)) doc.decisionBases = {};
  if (!isRecord(doc.commitments)) doc.commitments = {};
  if (!isRecord(doc.checkBacks)) doc.checkBacks = {};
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

export function createGoalInDoc(
  doc: WorkContinuityDurableState, stateDoc: Readonly<KuloDurableState>, asstDoc: Readonly<AssistantDurableState>, input: CreateGoalInput,
): GoalRecord {
  ensureWorkContinuityState(doc);
  const now = input.now ?? Date.now(), id = input.id?.trim() || continuityUid("goal");
  const topicId = reqContinuityText(input.topicId, "topicId", 128), owner = reqContinuityText(input.owner ?? "kulo", "owner", 128);
  const checkpoints = (input.checkpoints ?? []).map((cp) => validateGoalCheckpoint({ ...cp, at: cp.at ?? now })).slice(-MAX_CHECKPOINTS_PER_GOAL);
  const authEpoch = input.authEpoch?.trim() || computeWorkTargetAuthEpoch(stateDoc, asstDoc, {
    targetKey: `goal:${id}`, topicId, projectId: input.projectId, ownerId: owner, generation: 1,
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
    checkpoints, status: (input.status ?? "active") as GoalStatus, revision: 1, generation: 1, authEpoch, consecutiveNoProgress: 0, createdAt: now, updatedAt: now,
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
  if (genAdvanced) goal.generation++;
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
    evidenceRefs, recordedAt, dueAt: input.dueAt, status: input.status ?? "owed", deliveryRecordKey: input.deliveryRecordKey?.trim() || undefined, updatedAt: now,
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

