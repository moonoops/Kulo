import { createHash, randomUUID } from "node:crypto";
import * as P from "@kulo/protocol";
import type { AssistantWatchRule, TicketRecord } from "@kulo/protocol";
import { computeWatchRuleVersion, matchesWatchRuleApp } from "./assistant-matter.js";
import { isAssistantAppActive, type AssistantDurableState } from "./assistant-state.js";
import { KuloHttpError } from "./core/errors.js";
import { compact } from "./core/validation.js";
import { watchSources } from "./ongoing-plan.js";
import type { StoredCheckin } from "./recurring-calendar.js";
import {
  canInspectScheduleTarget, computeWorkTargetAuthEpoch, evaluateCrossAgentWorkAuthority,
  resolveScheduleCallerFromState, scheduleAuthorityDenied,
  type CrossAgentWorkCaller, type ScheduleCaller, type WorkAuthorityGrant,
} from "./schedule-authority.js";
import { isTicketUnfinished, resolveActiveRootConversationId, type KuloDurableState } from "./state.js";

export interface GoalAcceptanceCriterion { id: string; description: string; required: boolean }
export interface GoalCheckpoint { id: string; summary: string; assetId?: string; at: number }
export type GoalStatus = "active" | "waiting" | "paused" | "blocked" | "completed" | "cancelled";
export interface GoalRecord {
  id: string; topicId: string; conversationId: number; projectId?: string | null;
  ticketId?: string; ticketRunEpoch?: number;
  userWords: string; assistantDistillation: string; owner: string; supervisors: string[];
  acceptanceCriteria: ReadonlyArray<GoalAcceptanceCriterion>; stopCondition: string; deliveryTarget: string;
  monitoringSignal?: string; researchOutputFingerprint?: string;
  checkpoints: ReadonlyArray<GoalCheckpoint>; status: GoalStatus;
  revision: number; generation: number; authEpoch: string; consecutiveNoProgress: number;
  lastGrantRevision?: number; lastGrantUpdatedAt?: number;
  backupFrozen?: boolean; backupFreezeReason?: string;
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
  // Not part of RecordWorkCommitmentInput. Only actual settlement paths issue this receipt.
  closure?: { at: number; sourceEntryId: number; reason: "answered" | "completed" | "withdrawn" };
}

export type CheckBackStatus = "pending" | "paused" | "claimed" | "completed" | "cancelled";
export type CheckBackClaimant = "timer" | "receipt";
export interface CheckBackPendingExecution {
  claimedGeneration: number;
  claimant: CheckBackClaimant;
  claimedAt: number;
  receiptGoalId?: string;
  receiptTicketId?: string;
  receiptRunEpoch?: number;
  receiptSummary?: string;
}
export interface CheckBackRecord {
  id: string; goalId: string; ticketId?: string; ticketRunEpoch?: number;
  topicId: string; conversationId: number; title: string;
  revision: number; generation: number; goalGeneration?: number; goalAuthEpoch?: string;
  dueAt: number; stopCondition: string; deliveryTarget: string;
  status: CheckBackStatus; claimedBy?: CheckBackClaimant; claimedAt?: number;
  pendingExecution?: CheckBackPendingExecution; lastOutcome?: string;
  backupFrozen?: boolean; backupFreezeReason?: string;
  archived?: boolean; pauseReason?: string; pausedUntil?: number; createdAt: number; updatedAt: number;
}

export type ProactivePreferencesSavedReceipt = P.IdentitySaved & { proactivePreferencesRevision: number };

export interface WorkContinuityDurableState {
  revision: number; mutationEpoch?: number; checkBackSeq?: number; proactivePreferencesRevision?: number;
  backupRestoreFrozen?: boolean; backupFreezeReason?: string;
  proactivePreferencesSnapshot?: string; proactivePreferencesCommands?: Record<string, number>;
  proactivePreferencesCommandDigests?: Record<string, string>;
  proactivePreferencesReceipts?: Record<string, ProactivePreferencesSavedReceipt>;
  goalGenerationHighWater?: Record<string, number>;
  goalGrantRevisionHighWater?: Record<string, number>;
  goals: Record<string, GoalRecord>; decisionBases: Record<string, DecisionBasisRecord>;
  commitments: Record<string, WorkCommitmentRecord>; checkBacks: Record<string, CheckBackRecord>;
}

export interface CreateGoalInput {
  id?: string; topicId: string; conversationId: number; projectId?: string | null;
  ticketId?: string; ticketRunEpoch?: number;
  userWords: string; assistantDistillation: string;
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
  id?: string; goalId: string; ticketId?: string; ticketRunEpoch?: number; topicId: string; conversationId: number;
  title: string; dueAt: number; stopCondition: string; deliveryTarget: string; now?: number;
}
export type ClaimCheckBackFailureReason =
  | "not_found" | "not_yet_due" | "already_claimed" | "cancelled" | "paused"
  | "completed" | "stale_generation" | "ticket_unauthorized" | "stale_ticket_epoch";
export type ClaimCheckBackResult =
  | { claimed: true; record: CheckBackRecord }
  | { claimed: false; reason: ClaimCheckBackFailureReason; record?: CheckBackRecord };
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
export const CONTINUITY_BACKUP_RESTORE_PAUSE_REASON = "检测到旧备份恢复，已冻结历史自动任务，请重新确认授权" as const;
const BARE_HOST_PATH_RE = /(?:^|[\s"'`(])(?:file:\/\/|\/(?:Users|home|private|var|tmp|etc|opt|srv)\/[^\s"'`)]+|[A-Za-z]:\\[^\s"'`)]+)/i;
const escRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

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

export const isCommitmentOwed = (c: Pick<WorkCommitmentRecord, "status">): boolean =>
  c.status === "owed" || c.status === "deferred";

/** Preserve the transition time across replays. Never infer settlement from a summary or updatedAt. */
export function applyCommitmentStatus(
  c: WorkCommitmentRecord, next: WorkCommitmentStatus, now: number,
  proof?: { publicationRef?: string; sourceEntryId?: number },
) {
  if (isCommitmentOwed(c) && (next === "fulfilled" || next === "cancelled")) {
    const ref = /^pub:([1-9]\d*):([1-9]\d*)$/.exec(proof?.publicationRef ?? "");
    const publication = ref && Number(ref[1]) === c.conversationId ? Number(ref[2]) : undefined;
    const sourceEntryId = publication ?? proof?.sourceEntryId;
    if (sourceEntryId && sourceEntryId > 0 && Number.isSafeInteger(sourceEntryId) && now >= c.recordedAt) {
      c.closure = { at: now, sourceEntryId, reason: next === "cancelled" ? "withdrawn" : publication ? "answered" : "completed" };
    }
  } else if (next !== c.status) delete c.closure;
  c.status = next;
  c.updatedAt = Math.max(c.updatedAt, now);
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

export function computeProactivePreferencesOpDigest(
  action: "write" | "rollback",
  payload: { content?: string; backupId?: string },
): string {
  const normalized = action === "rollback"
    ? `rollback:${payload.backupId?.trim() ?? ""}`
    : `write:${payload.content ?? ""}`;
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

export function buildProactivePreferencesIdempotencyKeys(input: {
  userEntryId: number;
  action: "write" | "rollback";
  content?: string;
  backupId?: string;
  commandId?: string;
}): { opDigest: string; idempKey: string; cmdKey?: string } {
  const opDigest = computeProactivePreferencesOpDigest(input.action, input);
  const cleanCmd = input.commandId?.trim();
  const cmdKey = cleanCmd ? `cmd:${input.userEntryId}:${cleanCmd}` : undefined;
  const idempKey = cmdKey ?? `pref:${input.userEntryId}:${opDigest}`;
  return { opDigest, idempKey, cmdKey };
}

export function isCompleteProactivePreferencesReceipt(raw: unknown): raw is ProactivePreferencesSavedReceipt {
  if (!raw || typeof raw !== "object") return false;
  const r = raw as Partial<ProactivePreferencesSavedReceipt>;
  const ver = r.version as Partial<P.IdentityVersion> | undefined;
  const meta = r.metadata as Partial<P.IdentitySaved["metadata"]> | undefined;
  return r.file === "proactive-preferences.md"
    && Boolean(ver && typeof ver.directoryRevision === "number" && Number.isFinite(ver.directoryRevision)
      && (ver.sha256 === null || (typeof ver.sha256 === "string" && ver.sha256.length > 0)))
    && (r.backupId === null || typeof r.backupId === "string")
    && typeof r.unchanged === "boolean"
    && typeof r.proactivePreferencesRevision === "number" && Number.isFinite(r.proactivePreferencesRevision)
    && Boolean(meta && (meta.operation === "save" || meta.operation === "rollback")
      && typeof meta.savedAt === "string" && meta.savedAt.length > 0);
}

export function expandContinuityPrefCommandKeys(keys: { commandId?: string; idempotencyKey?: string; operationId?: string }): string[] {
  const out = new Set<string>(), op = keys.operationId?.trim(), ik = keys.idempotencyKey?.trim(), cmd = keys.commandId?.trim();
  if (cmd) { out.add(cmd); if (cmd.startsWith("webcmd:")) out.add(cmd.slice(7)); else if (!cmd.startsWith("cmd:")) out.add(`webcmd:${cmd}`); }
  if (ik) out.add(ik);
  if (!cmd && !ik && op) out.add(op.startsWith("op:") ? op : `op:${op}`);
  return [...out].filter(Boolean);
}

export function lookupProactivePreferencesCommandInDoc(
  doc: Readonly<WorkContinuityDurableState> | undefined,
  query: { commandId?: string; idempotencyKey?: string; operationId?: string; opDigest: string },
): { status: "none" } | { status: "conflict"; code?: string; message?: string } | { status: "completed"; receipt: ProactivePreferencesSavedReceipt } {
  if (!doc) return { status: "none" };
  const keys = expandContinuityPrefCommandKeys(query);
  for (const k of keys) {
    const prevDig = doc.proactivePreferencesCommandDigests?.[k];
    if (prevDig && prevDig !== query.opDigest) return { status: "conflict", code: "proactive_preferences_command_conflict", message: "同一幂等 commandId 不能用于不同的偏好修改内容。" };
  }
  for (const k of keys) {
    const rec = doc.proactivePreferencesReceipts?.[k];
    if (rec !== undefined) {
      if (!isCompleteProactivePreferencesReceipt(rec)) return { status: "conflict", code: "identityConflict", message: "历史幂等记录缺少原始完整保存回执，请重新读取主动提醒偏好后再提交。" };
      return { status: "completed", receipt: cloneContinuity({ ...rec, version: { ...rec.version, preferencesRevision: rec.proactivePreferencesRevision } }) };
    }
    if (doc.proactivePreferencesCommands?.[k] !== undefined) {
      return { status: "conflict", code: "identityConflict", message: "历史幂等记录缺少原始保存回执，请重新读取主动提醒偏好后再提交。" };
    }
  }
  return { status: "none" };
}

export const ruleVersion = (r: AssistantWatchRule) => computeWatchRuleVersion(r, r.plan?.revision ?? 1);

const isQuietHealthSourceId = (appId: string): boolean => {
  const n = appId.trim().toLowerCase();
  return n === "apple-health" || n === "com.apple.health" || n.startsWith("health:");
};
const isQuietHealthWatchRule = (r: Readonly<AssistantWatchRule>): boolean =>
  Boolean(r.apps?.some((a) => matchesWatchRuleApp(a, "apple-health", "Apple Health")));

/**
 * Unified real-time persisted watch-rule authorization check for quiet-hours DND exemption (`R4-03`).
 * Fail-closed when `recordedVersion` is absent or mismatched, when `expiresAt <= now` (including
 * rules triggered right before quiet hours), when paused/cancelled, target mismatched, or Apple Health.
 */
export function isLiveWatchRuleQuietExemptAuthorized(
  rules: readonly AssistantWatchRule[] | undefined,
  opts: { ruleId: string; topicId: string; now: number; recordedVersion: unknown },
): boolean {
  if (typeof opts.recordedVersion !== "string" || !opts.recordedVersion) return false;
  const r = rules?.find((x) => x.id === opts.ruleId);
  if (!r || (r.targetTopicId ?? "root") !== opts.topicId) return false;
  if (isQuietHealthWatchRule(r)) return false;
  if (r.plan?.cancelledAt || r.plan?.pauseReason || r.status === "paused") return false;
  if (r.expiresAt != null && r.expiresAt <= opts.now) return false;
  const statusOk = r.status === "active" || (r.status === "triggered" && (r.mode === "once" || r.expiresAt != null));
  if (!statusOk) return false;
  return ruleVersion(r) === opts.recordedVersion;
}

export function hasAuthorizedQuietExemptRecordedRule(
  doc: Readonly<Pick<AssistantDurableState, "watchRules">> | undefined,
  rec: Readonly<{ ruleIds: readonly string[]; ruleVersions?: Readonly<Record<string, string>>; sourceApp?: string; privateContext?: boolean }>,
  topicId: string,
  now: number,
): boolean {
  if (rec.privateContext === true || (rec.sourceApp && isQuietHealthSourceId(rec.sourceApp))) return false;
  if (!doc || (rec.sourceApp && !isAssistantAppActive(doc as AssistantDurableState, rec.sourceApp))) return false;
  return rec.ruleIds.some((ruleId) =>
    isLiveWatchRuleQuietExemptAuthorized(doc.watchRules, {
      ruleId, topicId, now, recordedVersion: rec.ruleVersions?.[ruleId],
    }),
  );
}

function hasAnyPerRecordBackupFreeze(doc: Readonly<WorkContinuityDurableState>): boolean {
  return Object.values(doc.goals).some((x) => Boolean(x?.backupFrozen))
    || Object.values(doc.checkBacks).some((x) => Boolean(x?.backupFrozen || x?.pauseReason === CONTINUITY_BACKUP_RESTORE_PAUSE_REASON));
}

const isGoalReconfirmed = (g: Readonly<GoalRecord> | undefined): boolean => {
  const eid = (g as { reconfirmedByEntryId?: unknown } | undefined)?.reconfirmedByEntryId;
  return Boolean(g && !g.backupFrozen && typeof eid === "number" && Number.isFinite(eid) && eid > 0);
};
const hasAnyReconfirmedGoal = (doc: Readonly<WorkContinuityDurableState>): boolean =>
  Object.values(doc.goals).some((g) => isGoalReconfirmed(g));

export function isGoalBackupFrozen(
  doc: Readonly<WorkContinuityDurableState>,
  goal?: Readonly<GoalRecord>,
): boolean {
  if (goal?.backupFrozen) return true;
  if (goal) {
    if (isGoalReconfirmed(goal) || (Object.keys(doc.goals).length > 0 && goal.status === "active")) return false;
    if (!doc.backupRestoreFrozen) return false;
    if (!hasAnyPerRecordBackupFreeze(doc)) return true;
    return goal.status === "paused";
  }
  return Boolean(doc.backupRestoreFrozen) && !hasAnyReconfirmedGoal(doc);
}

export function isCheckBackBackupFrozen(
  doc: Readonly<WorkContinuityDurableState>,
  cb: Readonly<CheckBackRecord>,
  parentGoal?: Readonly<GoalRecord>,
): boolean {
  const g = parentGoal ?? doc.goals[cb.goalId];
  if (cb.backupFrozen || g?.backupFrozen || cb.pauseReason === CONTINUITY_BACKUP_RESTORE_PAUSE_REASON) return true;
  return g ? isGoalBackupFrozen(doc, g) : isGoalBackupFrozen(doc, undefined);
}

export function assertNotBackupRestoreFrozen(frozen: boolean): void {
  if (frozen) throw new KuloHttpError(409, "backup_restore_frozen", CONTINUITY_BACKUP_RESTORE_PAUSE_REASON);
}

export function purgePendingWakesForCheckBackInMap(
  pendingWakes: Record<string, { key?: string; status?: string }> | undefined,
  checkBackId: string,
  maxClaimedGeneration?: number,
): number {
  if (!pendingWakes || !checkBackId) return 0;
  const prefix = `checkback:${checkBackId}:`;
  const exact = `checkback:${checkBackId}`;
  let removed = 0;
  for (const [idempKey, rec] of Object.entries(pendingWakes)) {
    if (!rec || rec.status === "dispatched") continue;
    const rawKey = typeof rec.key === "string" ? rec.key : idempKey;
    const matches = rawKey === exact || rawKey.startsWith(prefix) || idempKey.startsWith(prefix);
    if (!matches) continue;
    if (maxClaimedGeneration !== undefined && rawKey.startsWith(prefix)) {
      const genToken = Number(rawKey.slice(prefix.length).split(":")[0]);
      if (Number.isFinite(genToken) && genToken > maxClaimedGeneration) continue;
    }
    delete pendingWakes[idempKey];
    removed += 1;
  }
  return removed;
}

export function normalizeContinuityTicketId(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const stripped = trimmed.replace(/^ticket:/i, "").trim();
  return stripped || undefined;
}

export function extractReferencedTicketIds(
  stateDoc: Readonly<KuloDurableState> | undefined,
  fields: { ticketId?: string; monitoringSignal?: string; deliveryTarget?: string; stopCondition?: string },
): string[] {
  const found = new Set<string>();
  const explicit = normalizeContinuityTicketId(fields.ticketId);
  if (explicit) found.add(explicit);
  const scanTexts = [fields.monitoringSignal, fields.deliveryTarget, fields.stopCondition]
    .filter((s): s is string => typeof s === "string" && s.trim().length > 0);
  if (!scanTexts.length) return [...found];
  const knownIds = Object.keys(stateDoc?.tickets ?? {})
    .map((s) => s.trim())
    .filter((s) => s.length >= 2 && s !== "root" && s !== "chat");
  for (const text of scanTexts) {
    for (const m of text.matchAll(/\bticket:([A-Za-z0-9_:-]{2,128})(?![A-Za-z0-9_-])/gi)) {
      if (m[1]) found.add(m[1]);
    }
    for (const tid of knownIds) {
      if (new RegExp(`(?<![A-Za-z0-9_-])${escRegex(tid)}(?![A-Za-z0-9_-])`, "u").test(text)) found.add(tid);
    }
  }
  return [...found];
}

export function resolveEffectiveGoalOwnerTopicInState(
  stateDoc: Readonly<KuloDurableState> | undefined,
  goal: Readonly<GoalRecord>,
  grants?: Readonly<Record<string, WorkAuthorityGrant>>,
): { ownerId: string; topicId: string; conversationId: number } {
  const goalGrant = grants?.[`goal:${goal.id}`] ?? grants?.[goal.id];
  const ownerId = (goalGrant && goalGrant.generation >= goal.generation ? goalGrant.ownerId : undefined) || goal.owner || "kulo";
  if (!stateDoc) return { ownerId, topicId: goal.topicId, conversationId: goal.conversationId };
  if (ownerId === "kulo") {
    const gtp = goal.topicId === "root" ? stateDoc.topics?.root : stateDoc.topics?.[goal.topicId];
    const kuloInGoalTopic = goal.topicId === "root" || !gtp?.collaboration || gtp.collaboration.members.includes("kulo");
    if (kuloInGoalTopic && (!gtp || (gtp.deletedAt === undefined && !gtp.archived && !gtp.archivedFromRoot))) {
      return { ownerId, topicId: goal.topicId, conversationId: gtp?.conversationId ?? goal.conversationId };
    }
    const rootCid = resolveActiveRootConversationId(stateDoc);
    return { ownerId, topicId: "root", conversationId: rootCid };
  }
  const gtp = goal.topicId !== "root" ? stateDoc.topics?.[goal.topicId] : undefined;
  const ownerInGoalTopic = Boolean(
    gtp && gtp.deletedAt === undefined && !gtp.archived && !gtp.archivedFromRoot
    && (!gtp.collaboration || gtp.collaboration.members.includes(ownerId)),
  );
  if (ownerInGoalTopic && gtp) {
    return { ownerId, topicId: goal.topicId, conversationId: gtp.conversationId };
  }
  const memberTid = stateDoc.workspaceAgents?.[ownerId]?.topicId;
  const memberTp = memberTid && memberTid !== "root" ? stateDoc.topics?.[memberTid] : undefined;
  if (memberTid && memberTp && memberTp.deletedAt === undefined && !memberTp.archived && !memberTp.archivedFromRoot) {
    return { ownerId, topicId: memberTid, conversationId: memberTp.conversationId };
  }
  return { ownerId, topicId: goal.topicId, conversationId: goal.conversationId };
}

export function resolveValidContinuityTopic(
  stateDoc: Readonly<KuloDurableState>,
  tid: string | undefined,
  cid?: number,
): string | null {
  const hasTopics = Boolean(stateDoc.topics && Object.keys(stateDoc.topics).length > 0);
  const mapped = cid !== undefined && cid > 0 ? stateDoc.conversationToTopic?.[String(cid)] : undefined;
  const explicit = tid?.trim();
  if (explicit && mapped && explicit !== mapped) return null;
  const resolved = mapped || explicit || "root";
  if (resolved !== "root") {
    const tp = stateDoc.topics?.[resolved];
    if ((hasTopics && !tp) || tp?.deletedAt !== undefined || tp?.archived || tp?.archivedFromRoot) return null;
    if (tp && cid !== undefined && cid > 0 && Number(tp.conversationId) !== cid) return null;
  }
  return resolved;
}

export function findTicketGrantInMap(
  grants: Readonly<Record<string, WorkAuthorityGrant>> | undefined,
  ticketId: string,
  tTopic: string,
): WorkAuthorityGrant | undefined {
  if (!grants) return undefined;
  return grants[`ticket:${ticketId}`]
    ?? grants[ticketId]
    ?? grants[`topic:${tTopic}`]
    ?? (grants[tTopic]?.kind === "topic" ? grants[tTopic] : undefined);
}

export function canCallerFollowOrControlTicketInDocs(
  stateDoc: Readonly<KuloDurableState>,
  asstDoc: Readonly<AssistantDurableState> | undefined,
  grants: Readonly<Record<string, WorkAuthorityGrant>> | undefined,
  caller: Readonly<ScheduleCaller>,
  ticket: Readonly<TicketRecord>,
): boolean {
  if (caller.isWorker || !caller.topicId) return false;
  const tTopic = resolveValidContinuityTopic(stateDoc, ticket.originTopicId, ticket.originConversationId);
  if (!tTopic) return false;
  const tp = tTopic === "root" ? stateDoc.topics?.root : stateDoc.topics?.[tTopic];
  const directMember = tp?.collaboration?.kind === "direct" && tp.collaboration.members.length === 1
    ? tp.collaboration.members[0] : undefined;
  const grant = findTicketGrantInMap(grants, ticket.id, tTopic);
  const isCollaborativeMember = Boolean(
    tp?.collaboration && tp.collaboration.kind !== "direct" && tp.collaboration.members.includes(caller.callerId)
    && (caller.topicId === tTopic || (caller.callerId === "kulo" && caller.topicId === "root")),
  );
  const isNativeRootTopicDelegator = !tp?.collaboration && caller.callerId === "kulo"
    && (caller.topicId === "root" || caller.topicId === tTopic);
  const delegatedById = !directMember && (isCollaborativeMember || isNativeRootTopicDelegator)
    ? caller.callerId : undefined;
  const projectId = ticket.projectId ?? ticket.originProjectId ?? tp?.projectId;
  const auth = evaluateCrossAgentWorkAuthority(
    stateDoc,
    asstDoc,
    caller as CrossAgentWorkCaller,
    {
      targetKey: grant?.targetKey ?? `ticket:${ticket.id}`,
      kind: grant?.kind ?? "ticket",
      topicId: tTopic,
      projectId,
      directMemberId: directMember,
      delegatedById,
    },
    grant,
  );
  return Boolean(auth.follow || auth.control);
}

export function canAgentFollowOrControlTicketInDocs(
  stateDoc: Readonly<KuloDurableState>,
  asstDoc: Readonly<AssistantDurableState> | undefined,
  grants: Readonly<Record<string, WorkAuthorityGrant>> | undefined,
  agentId: string,
  ticket: Readonly<TicketRecord>,
  fallbackTopicId?: string,
  fallbackConversationId?: number,
): boolean {
  let agentTopicId: string | undefined;
  let agentConvId: number | undefined;
  if (agentId === "kulo") {
    const rootTp = stateDoc.topics?.root;
    if (rootTp && (rootTp.deletedAt !== undefined || rootTp.archived)) return false;
    agentTopicId = "root";
    agentConvId = rootTp?.conversationId ?? 1;
  } else {
    const ag = stateDoc.workspaceAgents?.[agentId];
    if (ag && ag.enabled === false) return false;
    agentTopicId = ag?.topicId ?? fallbackTopicId;
    const tp = agentTopicId ? stateDoc.topics?.[agentTopicId] : undefined;
    if (tp && (tp.deletedAt !== undefined || tp.archived || tp.archivedFromRoot)) return false;
    agentConvId = tp?.conversationId ?? fallbackConversationId ?? 0;
  }
  if (!agentTopicId) return false;
  const synthCaller: ScheduleCaller = {
    ...resolveScheduleCallerFromState(stateDoc, {
      conversationId: agentConvId ?? 0,
      topicId: agentTopicId,
      isAutomaticTurn: false,
    }),
    callerId: agentId,
    topicId: agentTopicId,
    isWorker: false,
    isAutomaticTurn: false,
  };
  return canCallerFollowOrControlTicketInDocs(stateDoc, asstDoc, grants, synthCaller, ticket);
}

export function assertCallerAuthorizedForReferencedTicketsInDocs(input: {
  stateDoc: Readonly<KuloDurableState>;
  asstDoc: Readonly<AssistantDurableState> | undefined;
  grants: Readonly<Record<string, WorkAuthorityGrant>> | undefined;
  caller: Readonly<ScheduleCaller>;
  fields: { ticketId?: string; monitoringSignal?: string; deliveryTarget?: string; stopCondition?: string };
  requireKnownTicket: boolean;
}): { primaryTicketId?: string; primaryTicketRunEpoch?: number } {
  const { stateDoc, asstDoc, grants, caller, fields, requireKnownTicket } = input;
  const referencedIds = extractReferencedTicketIds(stateDoc, fields);
  const explicitTid = normalizeContinuityTicketId(fields.ticketId);
  const hasTicketsMap = Object.keys(stateDoc.tickets ?? {}).length > 0;
  for (const tid of referencedIds) {
    const tk = stateDoc.tickets?.[tid];
    if (!tk) {
      if (requireKnownTicket || hasTicketsMap) {
        throw scheduleAuthorityDenied(`关联工单 '${tid}' 不存在或当前会话无权跟进/控制该工单。`);
      }
      continue;
    }
    if (!canCallerFollowOrControlTicketInDocs(stateDoc, asstDoc, grants, caller, tk)) {
      throw scheduleAuthorityDenied(`当前会话对关联工单 '${tid}' 未持有 follow 或 control 权限，禁止跨会话绑定。`);
    }
  }
  const primaryTicket = explicitTid ? stateDoc.tickets?.[explicitTid] : undefined;
  return compact({
    primaryTicketId: explicitTid,
    primaryTicketRunEpoch: primaryTicket?.runEpoch,
  });
}

export function verifySettledTicketAuthorityForCheckBackInDocs(input: {
  stateDoc: Readonly<KuloDurableState>;
  asstDoc: Readonly<AssistantDurableState> | undefined;
  grants: Readonly<Record<string, WorkAuthorityGrant>> | undefined;
  cb: Readonly<CheckBackRecord>;
  parentGoal: Readonly<GoalRecord> | undefined;
  receiptTicketId?: string;
  receiptRunEpoch?: number;
}): { ok: true } | { ok: false; reason: "ticket_unauthorized" | "stale_ticket_epoch" } {
  const { stateDoc, asstDoc, grants, cb, parentGoal, receiptTicketId, receiptRunEpoch } = input;
  const normInputTid = normalizeContinuityTicketId(receiptTicketId);
  const normCbTid = normalizeContinuityTicketId(cb.ticketId);
  const normGoalTid = normalizeContinuityTicketId(parentGoal?.ticketId);
  if (normInputTid && normCbTid && normInputTid !== normCbTid) {
    return { ok: false, reason: "ticket_unauthorized" };
  }
  const allTids = new Set<string>(
    extractReferencedTicketIds(stateDoc, {
      ticketId: normInputTid ?? normCbTid ?? normGoalTid,
      monitoringSignal: parentGoal?.monitoringSignal,
      deliveryTarget: cb.deliveryTarget,
      stopCondition: cb.stopCondition,
    }),
  );
  if (normInputTid) allTids.add(normInputTid);
  if (normCbTid) allTids.add(normCbTid);
  if (normGoalTid) allTids.add(normGoalTid);
  if (!allTids.size) return { ok: true };

  const hasTicketsMap = Object.keys(stateDoc.tickets ?? {}).length > 0;
  const goalOwner = parentGoal?.owner ?? "kulo";
  const cbTp = cb.topicId === "root" ? stateDoc.topics?.root : stateDoc.topics?.[cb.topicId];
  const cbTopicReader = cb.topicId === "root"
    ? "kulo"
    : (cbTp?.collaboration?.kind === "direct" && cbTp.collaboration.members.length === 1
      ? cbTp.collaboration.members[0] : undefined);

  for (const tid of allTids) {
    const liveTicket = stateDoc.tickets?.[tid];
    if (!liveTicket) {
      if (hasTicketsMap) return { ok: false, reason: "ticket_unauthorized" };
      continue;
    }
    if (normInputTid === tid && receiptRunEpoch !== undefined && liveTicket.runEpoch !== receiptRunEpoch) {
      return { ok: false, reason: "stale_ticket_epoch" };
    }
    if (normCbTid === tid && cb.ticketRunEpoch !== undefined && (
      liveTicket.runEpoch !== cb.ticketRunEpoch || (receiptRunEpoch !== undefined && receiptRunEpoch !== cb.ticketRunEpoch)
    )) {
      return { ok: false, reason: "stale_ticket_epoch" };
    }
    if (normGoalTid === tid && parentGoal?.ticketRunEpoch !== undefined && (
      liveTicket.runEpoch !== parentGoal.ticketRunEpoch || (receiptRunEpoch !== undefined && receiptRunEpoch !== parentGoal.ticketRunEpoch)
    )) {
      return { ok: false, reason: "stale_ticket_epoch" };
    }
    if (!canAgentFollowOrControlTicketInDocs(
      stateDoc, asstDoc, grants, goalOwner, liveTicket,
      parentGoal?.topicId ?? cb.topicId, parentGoal?.conversationId ?? cb.conversationId,
    )) {
      return { ok: false, reason: "ticket_unauthorized" };
    }
    const ticketOriginTopic = resolveValidContinuityTopic(stateDoc, liveTicket.originTopicId, liveTicket.originConversationId);
    if (cbTopicReader && cbTopicReader !== goalOwner && cb.topicId !== ticketOriginTopic) {
      if (!canAgentFollowOrControlTicketInDocs(stateDoc, asstDoc, grants, cbTopicReader, liveTicket, cb.topicId, cb.conversationId)) {
        return { ok: false, reason: "ticket_unauthorized" };
      }
    }
  }
  return { ok: true };
}

export type VerifyClaimedCheckBackResult =
  | { ok: true; record: CheckBackRecord }
  | {
      ok: false;
      reason: "not_claimed" | "invalid_topic" | "goal_cancelled" | "stale_goal_generation" | "ticket_unauthorized" | "stale_ticket_epoch";
      invalidated: boolean;
    };

export function evaluateClaimedCheckBackDispatchFailureInDocs(input: {
  cb: CheckBackRecord;
  parentGoal: Readonly<GoalRecord> | undefined;
  stateDoc: Readonly<KuloDurableState>;
  asstDoc: Readonly<AssistantDurableState> | undefined;
  grants: Readonly<Record<string, WorkAuthorityGrant>> | undefined;
}): { reason: Exclude<VerifyClaimedCheckBackResult & { ok: false }, never>["reason"]; outcome: string } | null {
  const { cb, parentGoal, stateDoc, asstDoc, grants } = input;
  if (parentGoal && parentGoal.owner !== "kulo" && cb.topicId === "root") {
    const ownerTarget = resolveEffectiveGoalOwnerTopicInState(stateDoc, parentGoal, grants);
    if (ownerTarget.topicId !== "root") {
      cb.topicId = ownerTarget.topicId;
      cb.conversationId = ownerTarget.conversationId;
    }
  }
  if (!resolveValidContinuityTopic(stateDoc, cb.topicId, cb.conversationId)) {
    return { reason: "invalid_topic", outcome: "invalid_topic" };
  }
  if (parentGoal) {
    if (parentGoal.status === "cancelled") return { reason: "goal_cancelled", outcome: "goal_cancelled" };
    if ((cb.goalGeneration !== undefined && cb.goalGeneration !== parentGoal.generation)
        || (cb.goalAuthEpoch !== undefined && cb.goalAuthEpoch !== parentGoal.authEpoch)) {
      return { reason: "stale_goal_generation", outcome: "stale_goal_generation" };
    }
    const goalGrant = grants?.[`goal:${parentGoal.id}`] ?? grants?.[parentGoal.id];
    const ownerId = parentGoal.owner || "kulo";
    const hasAgents = Boolean(stateDoc.workspaceAgents && Object.keys(stateDoc.workspaceAgents).length > 0);
    const ownerDisabled = ownerId !== "kulo" && hasAgents
      && (!stateDoc.workspaceAgents?.[ownerId] || stateDoc.workspaceAgents[ownerId]!.enabled === false);
    const liveGoalEpoch = asstDoc ? computeWorkTargetAuthEpoch(stateDoc, asstDoc, {
      targetKey: goalGrant?.targetKey ?? `goal:${parentGoal.id}`,
      topicId: goalGrant?.topicId ?? parentGoal.topicId,
      projectId: goalGrant?.projectId ?? parentGoal.projectId,
      ownerId: goalGrant?.ownerId ?? parentGoal.owner,
      supervisors: goalGrant?.supervisors ?? parentGoal.supervisors,
      generation: goalGrant?.generation ?? parentGoal.generation,
    }) : undefined;
    const epochDrifted = Boolean(
      liveGoalEpoch && parentGoal.authEpoch.startsWith("wa1:") && (
        goalGrant
          ? (!goalGrant.authEpoch.startsWith("wa1:") || goalGrant.authEpoch !== liveGoalEpoch || goalGrant.generation !== parentGoal.generation || goalGrant.ownerId !== parentGoal.owner)
          : (parentGoal.authEpoch !== liveGoalEpoch)
      ),
    );
    if (ownerDisabled || epochDrifted) return { reason: "stale_goal_generation", outcome: "stale_goal_generation" };
  }
  const tkAuth = verifySettledTicketAuthorityForCheckBackInDocs({
    stateDoc, asstDoc, grants, cb, parentGoal,
    receiptTicketId: cb.pendingExecution?.receiptTicketId,
    receiptRunEpoch: cb.pendingExecution?.receiptRunEpoch,
  });
  if (!tkAuth.ok) return { reason: tkAuth.reason, outcome: "stale_ticket_authority" };
  return null;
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
  const findTopicGrant = (tid: string): WorkAuthorityGrant | undefined =>
    grants[`topic:${tid}`] ?? (grants[tid]?.kind === "topic" ? grants[tid] : undefined);
  const resolveValidTopic = (tid: string | undefined, cid?: number) => resolveValidContinuityTopic(stateDoc, tid, cid);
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
    const cand = findTicketGrantInMap(grants, t.id, tTopic);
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
