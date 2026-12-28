import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import { UserEntry, type ConversationId, type EntryId, type EntryRecord, type Harness, type Tx } from "@earendil-works/pi-durable";
import type { AssistantQuietHours, AssistantWatchRule, IdentitySaved, IdentityVersion, OngoingTaskAction } from "@kulo/protocol";
import { computeWatchRuleVersion, isHealthAppId } from "./assistant-matter.js";
import { AssistantDoc, ensureAssistantState, isAssistantAppActive, recordWatchRulesTriggeredInDoc } from "./assistant-state.js";
import { KuloHttpError } from "./core/errors.js";
import { compact } from "./core/validation.js";
import {
  buildPendingRecoveryReceiptKey, evaluateProactivePreferencesText, hasExplicitProactivePreferenceIntent,
  IdentityFilesError, PROACTIVE_PREFERENCES_FILE, type KuloIdentityFiles, type ProactivePreferenceCandidate,
  type ProactivePreferenceEvaluation, type ProactivePreferencesCommandLookupInput,
  type ProactivePreferencesCommandLookupResult, type ProactivePreferencesPendingRecord,
} from "./identity-files.js";
import { isPersonalFeedbackEntry, matchesInteractionFeedback } from "./interaction-feedback-scope.js";
import { watchSources } from "./ongoing-plan.js";
import { forgottenForScope, PersonalityDoc } from "./personality-doc.js";
import { findMatchingForgottenTerm } from "./personality.js";
import {
  admitProactiveDeliveryInTx, allocateProactiveGenerationInTx, computeProactiveAuthEpoch,
  ensureProactiveDeliveryState, isAttachNextItemRevokedInDocs, ProactiveDeliveryDoc, settleProactiveDeliveryInTx,
  verifyRealPublicationOrReceiptInTx, type ProactiveDeliveryRecord,
} from "./proactive-delivery.js";
import { evaluateEffectiveQuietWindow } from "./quiet-window.js";
import { confirmCheckBack } from "./schedule-quiet.js";
import { KuloMainCheckinsDoc } from "./recurring-calendar.js";
import {
  computeWorkTargetAuthEpoch, detectAutomaticTurnFromDescendingEntries, extractUserEntryPlainText,
  isAutomaticScheduleTurnEntry, resolveScheduleCallerFromState, scheduleAuthorityDenied,
  type ScheduleCaller, type WorkAuthorityGrant,
} from "./schedule-authority.js";
import { isActiveRootConversation, KuloStateDoc } from "./state.js";
import { KuloUserEntry } from "./ui-cards.js";
import { projectClosedContextInTx, type ClosedContext } from "./working-memory.js";
import {
  appendGoalCheckpointInDoc, applyCommitmentStatus, applyGoalAuthorityGrantInDoc, authorizeControlCheckBackInDocs,
  authorizeCreateGoalInDocs, authorizeScheduleCheckBackInDocs, buildAuthorizedAgendaFromDocs,
  buildProactivePreferencesIdempotencyKeys, bumpProactivePreferencesRevisionInDoc,
  canCallerControlCheckBackInDocs, claimCheckBackInDoc, cloneContinuity as clone,
  completeCheckBackInDoc, computeProactivePreferencesOpDigest, controlCheckBackInDoc, createGoalInDoc, ensureWorkContinuityState,
  expandContinuityPrefCommandKeys, hasAuthorizedQuietExemptRecordedRule, invalidateClaimedCheckBackInDoc,
  isCommitmentOwed, isCompleteProactivePreferencesReceipt, isLiveWatchRuleQuietExemptAuthorized,
  lookupProactivePreferencesCommandInDoc, notifyCheckBackScheduleChanged,
  recordDecisionBasisInDoc, recordWorkCommitmentInDoc, recoverCheckBacksInDoc,
  reqContinuityText as reqText, rescheduleCheckBackInDoc, reviewDecisionBasisInDoc,
  scheduleCheckBackInDoc, updateGoalStatusInDoc, verifyClaimedCheckBackBeforeDispatchInDocs,
  WorkContinuityDoc,
  type AuthorizedAgendaView, type CheckBackRecord, type CheckBackScheduleListener,
  type ClaimCheckBackInput, type ClaimCheckBackResult, type CreateGoalInput, type DecisionBasisRecord,
  type GoalRecord, type GoalStatus, type PendingWakesMutableMap, type ProactivePreferencesSavedReceipt,
  type QueryAuthorizedAgendaOptions, type RecordDecisionBasisInput, type RecordWorkCommitmentInput,
  type ScheduleCheckBackInput, type VerifyClaimedCheckBackResult, type WorkCommitmentRecord,
  type WorkCommitmentStatus,
} from "./work-continuity-doc.js";
import { ensureWorkHandoffState, getWorkAuthorityGrantInTx, resolveProactivePreferencesTextInTx, WorkHandoffDoc } from "./work-handoff.js";
export * from "./work-continuity-doc.js";

export async function createGoalInTx(tx: Tx, input: CreateGoalInput): Promise<GoalRecord> {
  const [cont, st, asst, handoff] = await Promise.all([
    tx.doc(WorkContinuityDoc), tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(WorkHandoffDoc),
  ]);
  ensureWorkHandoffState(handoff);
  return createGoalInDoc(cont, st, asst, input, { grants: handoff.grants });
}

export async function syncGoalAuthorityFromGrantInTx(
  tx: Tx, input: { goalId?: string; targetKey?: string; grant?: WorkAuthorityGrant; now?: number },
): Promise<GoalRecord | null> {
  const [continuity, stateDoc, asstDoc, handoffDoc] = await Promise.all([
    tx.doc(WorkContinuityDoc), tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(WorkHandoffDoc),
  ]);
  ensureWorkContinuityState(continuity); ensureWorkHandoffState(handoffDoc);
  const key = input.grant?.targetKey ?? input.targetKey ?? (input.goalId ? `goal:${input.goalId}` : undefined);
  const stored = (key ? await getWorkAuthorityGrantInTx(tx, key) : undefined) ?? (input.goalId ? await getWorkAuthorityGrantInTx(tx, input.goalId) : undefined);
  const grant = input.grant ?? stored;
  if (!grant || !grant.authEpoch.startsWith("wa1:") || grant.authEpoch !== computeWorkTargetAuthEpoch(stateDoc, asstDoc, grant)) return null;
  const synced = applyGoalAuthorityGrantInDoc(continuity, grant, input.now ?? grant.updatedAt, {
    authoritativeGrant: stored, pendingWakes: handoffDoc.pendingWakes as PendingWakesMutableMap | undefined,
  });
  return synced ? clone(synced) : null;
}

export const appendGoalCheckpointInTx = async (
  tx: Tx,
  input: { goalId: string; id?: string; summary: string; assetId?: string; madeProgress?: boolean; researchOutputFingerprint?: string; status?: GoalStatus; expectedGeneration?: number; expectedAuthEpoch?: string; actorId?: string; now?: number },
): Promise<GoalRecord> => appendGoalCheckpointInDoc(await tx.doc(WorkContinuityDoc), input);

export async function updateGoalStatusInTx(
  tx: Tx,
  input: { goalId: string; status: GoalStatus; bumpGeneration?: boolean; authEpoch?: string; expectedGeneration?: number; expectedAuthEpoch?: string; actorId?: string; now?: number },
): Promise<GoalRecord> {
  const [cont, handoff] = await Promise.all([tx.doc(WorkContinuityDoc), tx.doc(WorkHandoffDoc)]);
  ensureWorkHandoffState(handoff);
  return updateGoalStatusInDoc(cont, { ...input, pendingWakes: handoff.pendingWakes as PendingWakesMutableMap | undefined });
}

export const recordDecisionBasisInTx = async (tx: Tx, input: RecordDecisionBasisInput): Promise<DecisionBasisRecord> =>
  recordDecisionBasisInDoc(await tx.doc(WorkContinuityDoc), input);

export const reviewDecisionBasisInTx = async (
  tx: Tx, input: { id: string; status: "challenged" | "revised"; revisedBy?: string; replacement?: Omit<RecordDecisionBasisInput, "topicId" | "conversationId" | "goalId">; now?: number },
): Promise<{ previous: DecisionBasisRecord; replacement?: DecisionBasisRecord }> =>
  reviewDecisionBasisInDoc(await tx.doc(WorkContinuityDoc), input);

export async function recordWorkCommitmentInTx(tx: Tx, input: RecordWorkCommitmentInput): Promise<WorkCommitmentRecord> {
  let baselineEntryId = input.baselineEntryId;
  if (baselineEntryId === undefined && typeof tx.latestEntryId === "function" && input.conversationId > 0) {
    try { baselineEntryId = Number((await tx.latestEntryId(input.conversationId as ConversationId)) ?? 0); } catch { baselineEntryId = undefined; }
  }
  return recordWorkCommitmentInDoc(await tx.doc(WorkContinuityDoc), { ...input, baselineEntryId });
}

export async function settleWorkCommitmentInTx(
  tx: Tx, input: { id: string; status: WorkCommitmentStatus; publicationRef?: string; sourceEntryId?: number; outcomeReason?: string; now?: number },
): Promise<WorkCommitmentRecord> {
  const [doc, deliveryDoc] = await Promise.all([tx.doc(WorkContinuityDoc), tx.doc(ProactiveDeliveryDoc)]);
  ensureWorkContinuityState(doc); ensureProactiveDeliveryState(deliveryDoc);
  const rec = doc.commitments[input.id];
  if (!rec) throw new KuloHttpError(404, "commitment_not_found", "承诺记录不存在。");
  const linked = rec.deliveryRecordKey ? deliveryDoc.records[rec.deliveryRecordKey] : undefined;
  let verifiedPublication: string | undefined;
  if (rec.actor === "kulo" && input.status === "fulfilled") {
    if (linked?.disposition === "wake_owner") {
      throw new KuloHttpError(409, "unverified_commitment_fulfillment", "内部 wake_owner 唤醒不是对用户的通知履约，拒绝结清承诺。");
    }
    const pubRef = input.publicationRef ?? linked?.publicationRef;
    const pubOk = pubRef !== undefined && await verifyRealPublicationOrReceiptInTx(tx, {
      conversationId: rec.conversationId, targetTopicId: rec.topicId, publicationRef: pubRef,
      deliveryRecord: linked, deliveryKey: rec.deliveryRecordKey, commitmentId: rec.id,
      minCreatedAt: rec.recordedAt, baselineEntryId: rec.baselineEntryId, claim: true, outcomeReason: input.outcomeReason,
    });
    const notifOk = input.publicationRef === undefined && Boolean(
      linked && linked.conversationId === rec.conversationId
      && linked.reviewOutcome !== "cancelled" && !linked.notificationPending
      && typeof linked.notifiedAt === "number" && Number.isFinite(linked.notifiedAt) && linked.notifiedAt > 0,
    );
    if ((!pubOk && !notifOk) || (linked && linked.conversationId !== rec.conversationId)) {
      throw new KuloHttpError(409, "unverified_commitment_fulfillment", "缺少真实发布凭据或已确认通知收据，拒绝虚假结清承诺。");
    }
    if (pubOk) verifiedPublication = pubRef;
  }
  const now = input.now ?? Date.now();
  const source = !verifiedPublication && input.sourceEntryId ? await tx.entry(input.sourceEntryId as EntryId) : undefined;
  const userEntry = source && source.conversationId === rec.conversationId && (UserEntry.is(source) || KuloUserEntry.is(source));
  applyCommitmentStatus(rec, input.status, now, { publicationRef: verifiedPublication, sourceEntryId: userEntry ? +source.id : undefined });
  if (rec.deliveryRecordKey) {
    if (input.status === "fulfilled" || input.status === "cancelled") {
      const ok = input.status === "fulfilled";
      await settleProactiveDeliveryInTx(tx, rec.deliveryRecordKey, {
        reviewOutcome: ok ? "publish_requested" : "cancelled", disposition: ok ? "deliver" : "record",
        deliveryStatus: ok ? "published" : "none", publicationRef: ok ? (input.publicationRef ?? linked?.publicationRef) : undefined,
        outcomeReason: input.outcomeReason ?? (ok ? "commitment_fulfilled" : "commitment_cancelled"), now,
      });
    } else if (linked && linked.reviewOutcome !== "cancelled" && linked.deliveryStatus !== "published") {
      linked.deliveryStatus = input.status; linked.updatedAt = now;
    }
  }
  doc.revision++; return clone(rec);
}

export async function readClosedContextInTx(tx: Tx, cid: number, now: number, retained?: (row: ClosedContext) => boolean) {
  const [doc, delivery, state, assistantDoc] = await Promise.all([
    tx.doc(WorkContinuityDoc), tx.doc(ProactiveDeliveryDoc), tx.doc(KuloStateDoc), tx.doc(AssistantDoc),
  ]);
  const commitments = Object.values(doc.commitments ?? {}).filter(c => {
    if (!c.closure || c.conversationId !== cid) return false;
    if (!c.deliveryRecordKey) return true;
    const d = delivery.records[c.deliveryRecordKey];
    if (!d || d.conversationId !== cid || d.target !== c.topicId || d.privateContext || d.deliveryStatus !== "published"
      || !d.sourceApp || isHealthAppId(d.sourceApp) || d.disposition === "wake_owner"
      || (c.closure.reason === "answered" && d.publicationRef !== `pub:${cid}:${c.closure.sourceEntryId}`)) return false;
    return !isAttachNextItemRevokedInDocs({
      id: c.id, topicId: c.topicId, conversationId: cid, summary: c.summary, createdAt: c.recordedAt, deliveryRecordKey: d.key,
    }, delivery, state, { assistantDoc });
  });
  return projectClosedContextInTx(tx, cid, now, commitments, retained);
}

export interface SettleFiniteWatchHitInput {
  ruleId: string; now: number; wakeId?: string; goalId?: string; topicId?: string; conversationId?: number;
  projectId?: string | null; situationId?: string; situationKey?: string; sourceApp?: string; sourceLabel?: string;
  title: string; summary: string; evidenceRefs?: readonly string[]; sourceEventIds?: readonly string[];
  isCritical?: boolean; quietHours?: AssistantQuietHours; proactivePreferencesText?: string; ledgerDbPath?: string;
}
export type SettleFiniteWatchHitResult =
  | { settled: true; quietDeferred: boolean; quietEndsAt?: number; rule: AssistantWatchRule; commitment: WorkCommitmentRecord; delivery: ProactiveDeliveryRecord }
  | { settled: false; reason: "rule_not_found" | "rule_inactive" | "already_triggered" | "not_finite_watch" };

async function evaluateWatchQuietInTx(
  tx: Tx, opts: { now: number; topicId: string; projectId?: string | null; isCritical?: boolean; isWatchRule?: boolean; quietHours?: AssistantQuietHours; proactivePreferencesText?: string; ledgerDbPath?: string },
) {
  const st = await tx.doc(KuloStateDoc), tp = st.topics?.[opts.topicId];
  const { text: prefsText } = await resolveProactivePreferencesTextInTx(tx, {
    explicitText: opts.proactivePreferencesText, ledgerDbPath: opts.ledgerDbPath, projectId: opts.projectId ?? tp?.projectId,
  });
  return evaluateEffectiveQuietWindow({
    nowMs: opts.now, quietHours: opts.quietHours, proactivePreferencesText: prefsText,
    isCritical: opts.isCritical, isWatchRule: opts.isWatchRule ?? true, timezone: opts.quietHours?.timezone,
  });
}

async function recordQuietWatchObligationInTx(
  tx: Tx, rule: AssistantWatchRule, input: SettleFiniteWatchHitInput, quietDeferred: boolean, quietEndsAt?: number,
): Promise<{ commitment: WorkCommitmentRecord; delivery: ProactiveDeliveryRecord }> {
  const stateDoc = await tx.doc(KuloStateDoc);
  const topicId = input.topicId ?? rule.targetTopicId ?? "root", topic = stateDoc.topics?.[topicId];
  const conversationId = input.conversationId ?? topic?.conversationId ?? 1;
  const wakeId = input.wakeId?.trim() || `watch-hit:${rule.id}`, generation = await allocateProactiveGenerationInTx(tx, wakeId, topicId);
  const sourceApp = input.sourceApp ?? watchSources(rule)[0] ?? "assistant", sitKey = input.situationKey ?? `watch:${rule.id}`;
  const delivery = await admitProactiveDeliveryInTx(tx, {
    wakeId, target: topicId, conversationId, generation, track: "requested",
    situationId: input.situationId ?? sitKey, situationKey: sitKey, sourceApp, sourceLabel: input.sourceLabel ?? rule.label,
    title: reqText(input.title, "title", 200), summary: reqText(input.summary, "summary", 1_000),
    isCritical: input.isCritical, preExistingOwed: true, matterObligationPreserved: true,
    ruleIds: [rule.id], ruleVersions: { [rule.id]: computeWatchRuleVersion(rule) },
    sourceEventIds: input.sourceEventIds ? [...input.sourceEventIds] : undefined,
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
  return { commitment, delivery: clone(delivery) };
}

export async function settleFiniteWatchHitInTx(tx: Tx, input: SettleFiniteWatchHitInput): Promise<SettleFiniteWatchHitResult> {
  const asstDoc = await tx.doc(AssistantDoc); ensureAssistantState(asstDoc);
  const rule = asstDoc.watchRules?.find((r) => r.id === input.ruleId);
  if (!rule) return { settled: false, reason: "rule_not_found" };
  if (rule.status === "triggered") return { settled: false, reason: "already_triggered" };
  if (rule.status !== "active" || rule.plan?.cancelledAt || rule.plan?.pauseReason || (rule.expiresAt !== undefined && input.now > rule.expiresAt)) {
    return { settled: false, reason: "rule_inactive" };
  }
  if (rule.mode !== "once" && rule.expiresAt === undefined) return { settled: false, reason: "not_finite_watch" };
  if (input.situationId) {
    rule.plan ??= { revision: 1 }; rule.plan.lastSituationId = input.situationId;
    delete rule.plan.lastWake; delete rule.plan.stopRequestedAt;
  }
  Object.assign(rule, { status: "triggered" as const, lastTriggeredAt: input.now, triggerCount: (rule.triggerCount ?? 0) + 1, updatedAt: input.now });
  asstDoc.revision++;
  const qh = input.quietHours ?? asstDoc.quietHours, topicId = input.topicId ?? rule.targetTopicId ?? "root";
  const isWatchExempt = isLiveWatchRuleQuietExemptAuthorized(asstDoc.watchRules, {
    ruleId: rule.id, topicId, now: input.now, recordedVersion: computeWatchRuleVersion(rule),
  });
  const effQuiet = await evaluateWatchQuietInTx(tx, {
    now: input.now, topicId, projectId: input.projectId, isCritical: input.isCritical, isWatchRule: isWatchExempt,
    quietHours: qh, proactivePreferencesText: input.proactivePreferencesText, ledgerDbPath: input.ledgerDbPath,
  });
  const quietDeferred = effQuiet.quiet, quietEndsAt = quietDeferred ? (effQuiet.nextEffectiveWakeAt ?? undefined) : undefined;
  const { commitment, delivery } = await recordQuietWatchObligationInTx(tx, rule, input, quietDeferred, quietEndsAt);
  return { settled: true, quietDeferred, quietEndsAt, rule: clone(rule), commitment, delivery };
}

export async function settleQuietHoursMatchedWatchRulesInTx(
  tx: Tx,
  input: {
    rules: readonly Pick<AssistantWatchRule, "id">[]; now: number; topicId?: string; conversationId?: number;
    situationId?: string; situationKey?: string; sourceApp?: string; sourceLabel?: string;
    title: string; summary: string; eventIds?: readonly string[]; quietHours?: AssistantQuietHours;
    proactivePreferencesText?: string; ledgerDbPath?: string;
  },
): Promise<Array<{ rule: AssistantWatchRule; commitment: WorkCommitmentRecord; delivery: ProactiveDeliveryRecord }>> {
  const asstDoc = await tx.doc(AssistantDoc); ensureAssistantState(asstDoc);
  const qh = input.quietHours ?? asstDoc.quietHours;
  const out: Array<{ rule: AssistantWatchRule; commitment: WorkCommitmentRecord; delivery: ProactiveDeliveryRecord }> = [];
  for (const cand of input.rules) {
    const live = asstDoc.watchRules?.find((r) => r.id === cand.id);
    if (!live || live.status !== "active" || live.plan?.cancelledAt || live.plan?.pauseReason) continue;
    if (live.mode === "once" || live.expiresAt !== undefined) {
      const res = await settleFiniteWatchHitInTx(tx, {
        ruleId: live.id, now: input.now, topicId: input.topicId, conversationId: input.conversationId,
        situationId: input.situationId, situationKey: input.situationKey, sourceApp: input.sourceApp,
        sourceLabel: input.sourceLabel, title: input.title, summary: input.summary,
        sourceEventIds: input.eventIds, quietHours: qh, proactivePreferencesText: input.proactivePreferencesText, ledgerDbPath: input.ledgerDbPath,
      });
      if (res.settled) out.push({ rule: res.rule, commitment: res.commitment, delivery: res.delivery });
    } else {
      const effTopicId = input.topicId ?? live.targetTopicId ?? "root";
      const isWatchExempt = isLiveWatchRuleQuietExemptAuthorized(asstDoc.watchRules, {
        ruleId: live.id, topicId: effTopicId, now: input.now, recordedVersion: computeWatchRuleVersion(live),
      });
      const eff = await evaluateWatchQuietInTx(tx, {
        now: input.now, topicId: effTopicId, quietHours: qh, isWatchRule: isWatchExempt,
        proactivePreferencesText: input.proactivePreferencesText, ledgerDbPath: input.ledgerDbPath,
      });
      recordWatchRulesTriggeredInDoc(asstDoc, [live.id], input.now, input.situationId);
      const { commitment, delivery } = await recordQuietWatchObligationInTx(tx, live, {
        ruleId: live.id, now: input.now, wakeId: `watch-quiet:${live.id}:${input.situationId ?? input.now}`,
        topicId: input.topicId, conversationId: input.conversationId, situationId: input.situationId,
        situationKey: input.situationKey, sourceApp: input.sourceApp, sourceLabel: input.sourceLabel,
        title: input.title, summary: input.summary, sourceEventIds: input.eventIds, quietHours: qh,
      }, true, eff.nextEffectiveWakeAt ?? undefined);
      out.push({ rule: clone(live), commitment, delivery });
    }
  }
  return out;
}

async function resolveCurrentUserTurnEntry(harness: Harness, cid: number, explicitEntryId: number | undefined, ctx: Context) {
  const conv = await harness.conversation(cid as ConversationId, ctx).catch(() => undefined);
  const page = conv ? await conv.entries({ order: "descending" }, 40, undefined, ctx).catch(() => undefined) : undefined;
  if (!page?.items.length || (explicitEntryId === undefined && detectAutomaticTurnFromDescendingEntries(page.items))) {
    throw scheduleAuthorityDenied("自动唤醒、卡片动作或后台回执回合严禁写入主动提醒偏好。");
  }
  const cand = explicitEntryId !== undefined
    ? (page.items.find((e) => Number(e.id) === explicitEntryId) ?? await harness.commit((tx) => tx.entry(explicitEntryId as EntryId), ctx).catch(() => undefined))
    : page.items.find((e) => (KuloUserEntry.is(e) || UserEntry.is(e)) && !isAutomaticScheduleTurnEntry(e));
  if (!cand || Number(cand.conversationId) !== cid || !(KuloUserEntry.is(cand) || UserEntry.is(cand)) || isAutomaticScheduleTurnEntry(cand) || !isPersonalFeedbackEntry(cand)) {
    throw scheduleAuthorityDenied("仅允许在真实用户发言回合修改主动提醒偏好。");
  }
  return { userEntry: cand, previous: page.items.filter(e => Number(e.id) < Number(cand.id)) };
}

export interface CommitProactivePreferencesOperationInput {
  operationId: string; operation: "save" | "rollback"; commandId?: string; idempotencyKey: string; extraReceiptKey?: string; opDigest?: string;
  opSummary: string; expectedSha256?: string | null; targetSha256: string | null; backupId: string | null;
  directoryRevision: number; preferencesRevision: number; savedAt: string; restoredMissing: boolean; unchanged?: boolean; content: string;
}

export const lookupProactivePreferencesCommand = async (
  harness: Harness, query: ProactivePreferencesCommandLookupInput, ctx: Context = BG,
): Promise<ProactivePreferencesCommandLookupResult> =>
  lookupProactivePreferencesCommandInDoc(await harness.snapshot(WorkContinuityDoc, ctx), query);

export async function commitProactivePreferencesOperationInTx(
  tx: Tx, p: CommitProactivePreferencesOperationInput,
): Promise<{ rev: number; receipt: ProactivePreferencesSavedReceipt; deduplicated: boolean }> {
  const doc = await tx.doc(WorkContinuityDoc); ensureWorkContinuityState(doc);
  const baseKeys = expandContinuityPrefCommandKeys({ operationId: p.operationId, idempotencyKey: p.idempotencyKey, commandId: p.commandId });
  const lookupKeys = p.extraReceiptKey ? [...new Set([...baseKeys, p.extraReceiptKey])] : baseKeys;
  if (p.opDigest) {
    for (const k of lookupKeys) {
      if (doc.proactivePreferencesCommandDigests?.[k] && doc.proactivePreferencesCommandDigests[k] !== p.opDigest) {
        throw new IdentityFilesError(409, "proactive_preferences_command_conflict", "同一幂等 commandId 不能用于不同的偏好修改内容。");
      }
    }
  }
  const existing = lookupKeys.map((k) => doc.proactivePreferencesReceipts?.[k]).find((r): r is ProactivePreferencesSavedReceipt => isCompleteProactivePreferencesReceipt(r));
  if (existing) {
    const rev = existing.proactivePreferencesRevision;
    doc.proactivePreferencesCommands ??= {}; doc.proactivePreferencesReceipts ??= {}; doc.proactivePreferencesCommandDigests ??= {};
    for (const k of lookupKeys) {
      doc.proactivePreferencesCommands[k] = rev;
      doc.proactivePreferencesReceipts[k] = clone(existing);
      if (p.opDigest) doc.proactivePreferencesCommandDigests[k] = p.opDigest;
    }
    if ((doc.proactivePreferencesRevision ?? 0) < rev) {
      doc.proactivePreferencesRevision = rev;
      const clean = p.content.trim();
      if (clean) doc.proactivePreferencesSnapshot = clean.slice(0, 16_000); else delete doc.proactivePreferencesSnapshot;
      doc.revision += 1;
    }
    return { rev, receipt: clone(existing), deduplicated: true };
  }
  const unchanged = Boolean(p.unchanged);
  if (!unchanged && p.preferencesRevision > (doc.proactivePreferencesRevision ?? 0) + 1) doc.proactivePreferencesRevision = p.preferencesRevision - 1;
  const rev = unchanged ? Math.max(doc.proactivePreferencesRevision ?? 0, p.preferencesRevision) : bumpProactivePreferencesRevisionInDoc(doc, p.content);
  const receipt: ProactivePreferencesSavedReceipt = {
    file: PROACTIVE_PREFERENCES_FILE, version: { directoryRevision: p.directoryRevision, sha256: p.targetSha256, preferencesRevision: rev },
    backupId: p.backupId, unchanged, metadata: { operation: p.operation, summary: p.opSummary, savedAt: p.savedAt, restoredMissing: p.restoredMissing }, proactivePreferencesRevision: rev,
  };
  doc.proactivePreferencesCommands ??= {}; doc.proactivePreferencesReceipts ??= {}; doc.proactivePreferencesCommandDigests ??= {};
  for (const k of lookupKeys) {
    doc.proactivePreferencesCommands[k] = rev;
    doc.proactivePreferencesReceipts[k] = clone(receipt);
    if (p.opDigest) doc.proactivePreferencesCommandDigests[k] = p.opDigest;
  }
  const keys = Object.keys(doc.proactivePreferencesCommands);
  if (keys.length > 256) for (const k of keys.slice(0, keys.length - 256)) {
    delete doc.proactivePreferencesCommands[k]; delete doc.proactivePreferencesReceipts[k]; delete doc.proactivePreferencesCommandDigests?.[k];
  }
  return { rev, receipt: clone(receipt), deduplicated: false };
}

export const reconcileProactivePreferencesPendingRecord = async (harness: Harness, pending: ProactivePreferencesPendingRecord & { content: string }, ctx: Context = BG): Promise<number> => {
  const opDigest = pending.opDigest ?? computeProactivePreferencesOpDigest(pending.operation === "rollback" ? "rollback" : "write", {
    content: pending.content, backupId: pending.backupId,
  });
  const extraReceiptKey = !pending.commandId ? buildPendingRecoveryReceiptKey({
    operation: pending.operation, directoryRevision: pending.directoryRevision,
    expectedPreferencesRevision: Math.max(0, pending.preferencesRevision - 1),
    expectedSha256: pending.expectedSha256, targetSha256: pending.targetSha256, opDigest,
  }) : undefined;
  return (await harness.commit((tx) => commitProactivePreferencesOperationInTx(tx, { ...pending, opDigest, extraReceiptKey, unchanged: false }), ctx)).rev;
};

export async function mutateProactivePreferencesWithRevision(
  harness: Harness, identityFiles: KuloIdentityFiles,
  input: {
    action?: "write" | "rollback"; expected: IdentityVersion; expectedPreferencesRevision?: number;
    content?: string; backupId?: string; summary: string; commandId?: string; conversationId?: number; userEntryId?: number;
  },
  ctx: Context = BG,
): Promise<IdentitySaved & { proactivePreferencesRevision: number }> {
  const stSnap = await harness.snapshot(KuloStateDoc, ctx);
  const cid = Number(input.conversationId ?? stSnap?.activeRootConversationId ?? stSnap?.topics?.root?.conversationId ?? 1);
  if ((stSnap && !isActiveRootConversation(cid, stSnap)) || stSnap?.topics?.root?.archived || stSnap?.conversationToTicket?.[String(cid)] || stSnap?.conversationToSubagent?.[String(cid)]) {
    throw scheduleAuthorityDenied("仅允许在 Kulo 主会话中更新主动提醒偏好。");
  }
  const act = input.action ?? "write";
  const { userEntry, previous } = await resolveCurrentUserTurnEntry(harness, cid, input.userEntryId, ctx);
  const userText = extractUserEntryPlainText(userEntry).trim();
  if (!hasExplicitProactivePreferenceIntent(userText, act)) {
    throw scheduleAuthorityDenied("当前用户消息未包含明确的主动提醒或静默免打扰偏好设置意图，禁止永久改写偏好。");
  }
  const uid = Number(userEntry.id);
  const { opDigest, idempKey, cmdKey } = buildProactivePreferencesIdempotencyKeys({
    userEntryId: uid, action: act, content: input.content, backupId: input.backupId, commandId: input.commandId,
  });
  const expRev = input.expectedPreferencesRevision ?? input.expected.preferencesRevision;
  const operationId = `ppop-${computeProactivePreferencesOpDigest("write", { content: idempKey }).slice(0, 32)}`;

  if (!identityFiles.hasProactivePreferencesCommandLookup) {
    identityFiles.setProactivePreferencesCommandLookup((q) => lookupProactivePreferencesCommand(harness, q, BG));
  }
  const lockHooks = {
    expectedPreferencesRevision: expRev,
    ...(cmdKey ? {} : { operationId }),
    commandId: cmdKey,
    idempotencyKey: idempKey,
    opDigest,
    reconcilePendingInLock: (pending: ProactivePreferencesPendingRecord & { content: string }) =>
      reconcileProactivePreferencesPendingRecord(harness, pending, ctx),
    beforeCommitInLock: async (info: { currentRevision: number; currentContent: string; currentVersion: IdentityVersion; exists: boolean; lastBackupId: string | null }) => {
      const snap = await harness.snapshot(WorkContinuityDoc, ctx);
      const authRev = Math.max(snap?.proactivePreferencesRevision ?? 0, info.currentRevision);
      identityFiles.syncProactivePreferencesRevisionFloor(authRev);
      for (const k of cmdKey ? [cmdKey, idempKey] : [idempKey]) {
        if (snap?.proactivePreferencesCommandDigests?.[k] && snap.proactivePreferencesCommandDigests[k] !== opDigest) {
          throw new IdentityFilesError(409, "proactive_preferences_command_conflict", "同一幂等 commandId 不能用于不同的偏好修改内容。");
        }
      }
      const existingReceipt = snap?.proactivePreferencesReceipts?.[idempKey]
        ?? (cmdKey ? snap?.proactivePreferencesReceipts?.[cmdKey] : snap?.proactivePreferencesReceipts?.[`op:${operationId}`]);
      if (existingReceipt !== undefined) {
        if (!isCompleteProactivePreferencesReceipt(existingReceipt)) {
          throw new IdentityFilesError(
            409, "identityConflict",
            "历史幂等记录缺少原始完整保存回执，禁止拼接当前磁盘版本，请重新读取主动提醒偏好后再提交。",
          );
        }
        return {
          shortCircuit: clone({
            ...existingReceipt,
            version: { ...existingReceipt.version, preferencesRevision: existingReceipt.proactivePreferencesRevision },
          }),
        };
      }
      const existingRev = snap?.proactivePreferencesCommands?.[idempKey] ?? (cmdKey ? snap?.proactivePreferencesCommands?.[cmdKey] : undefined);
      if (existingRev !== undefined) {
        throw new IdentityFilesError(
          409, "identityConflict",
          "历史幂等记录仅存修订号而缺失原始完整回执（sha256/backupId），禁止使用当前磁盘状态伪造历史回执，请重新读取后再保存。",
        );
      }
      if (authRev > 0 ? expRev !== authRev : (expRev !== undefined && expRev !== 0)) {
        throw new IdentityFilesError(409, "identityConflict", "主动提醒偏好版本已发生变更（ABA 冲突），请重新读取后再保存。");
      }
      if (act === "write" && !matchesInteractionFeedback(userText, info.currentContent, input.content ?? "", previous)) {
        throw scheduleAuthorityDenied("只可调整本人所指的互动偏好，用「原话中的具体话题」限定范围，保留其他条目。若不确定请先问清，未保存。");
      }
    },
    commitInLock: (c: {
      operationId?: string; commandId?: string; idempotencyKey?: string; opDigest?: string; expectedSha256?: string | null;
      operation: "save" | "rollback"; unchanged: boolean; nextContent: string;
      nextVersion: IdentityVersion; backupId: string | null; proposedRevision: number;
      metadata: IdentitySaved["metadata"];
    }) =>
      harness.commit(async (tx) => (await commitProactivePreferencesOperationInTx(tx, {
        operationId: c.operationId ?? operationId,
        operation: c.operation,
        commandId: c.commandId ?? cmdKey,
        idempotencyKey: c.idempotencyKey ?? idempKey,
        opDigest: c.opDigest ?? opDigest,
        opSummary: c.metadata.summary,
        expectedSha256: c.expectedSha256 ?? input.expected.sha256,
        targetSha256: c.nextVersion.sha256,
        backupId: c.backupId,
        directoryRevision: c.nextVersion.directoryRevision,
        preferencesRevision: c.proposedRevision,
        savedAt: c.metadata.savedAt,
        restoredMissing: c.metadata.restoredMissing,
        unchanged: c.unchanged,
        content: c.nextContent,
      })).rev, ctx),
  };
  const saved = act === "rollback"
    ? await identityFiles.rollbackProactivePreferences({ expected: input.expected, expectedPreferencesRevision: expRev, backupId: input.backupId, summary: input.summary }, lockHooks)
    : await identityFiles.saveProactivePreferences({ expected: input.expected, expectedPreferencesRevision: expRev, content: input.content, summary: input.summary }, lockHooks);
  const rev = (saved as { proactivePreferencesRevision?: number }).proactivePreferencesRevision
    ?? (await harness.snapshot(WorkContinuityDoc, ctx))?.proactivePreferencesRevision ?? identityFiles.proactivePreferencesRevision;
  return { ...saved, version: { ...saved.version, preferencesRevision: rev }, proactivePreferencesRevision: rev };
}

export async function evaluateAssistantProactiveAdmission(
  harness: Harness,
  input: ProactivePreferenceCandidate & { ledgerDbPath?: string; getPreferencesText?: () => string | undefined | Promise<string | undefined>; isWatchRule?: boolean },
  ctx: Context = BG,
): Promise<{ evaluation: ProactivePreferenceEvaluation; revision: number; effectiveQuiet: ReturnType<typeof evaluateEffectiveQuietWindow> }> {
  const explicitText = input.getPreferencesText ? await input.getPreferencesText() : undefined;
  const { text, revision, qh } = await harness.commit(async (tx) => {
    const [st, asst] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(AssistantDoc)]);
    const resolved = await resolveProactivePreferencesTextInTx(tx, {
      explicitText, ledgerDbPath: input.ledgerDbPath, projectId: input.topicId ? st.topics?.[input.topicId]?.projectId : undefined,
    });
    return { ...resolved, qh: asst.quietHours ? clone(asst.quietHours) : undefined };
  }, ctx);
  const effectiveQuiet = evaluateEffectiveQuietWindow({
    nowMs: input.nowMs ?? Date.now(), quietHours: qh, proactivePreferencesText: text,
    isCritical: input.isCritical, isWatchRule: input.isWatchRule ?? (input.track === "requested"), timezone: input.timezone ?? qh?.timezone,
  });
  return { evaluation: evaluateProactivePreferencesText(text, input), revision, effectiveQuiet };
}

export function hasPersistedDeferredBackstageDraft(rec: Readonly<ProactiveDeliveryRecord> | undefined): boolean {
  if (!rec) return false;
  const d = rec as { deferredDraftText?: unknown; deferredDisposition?: unknown; deferredReviewOutcome?: unknown };
  return Boolean(
    (typeof d.deferredDraftText === "string" && d.deferredDraftText.trim().length > 0)
    || (typeof d.deferredDisposition === "string" && d.deferredDisposition.trim().length > 0)
    || (typeof d.deferredReviewOutcome === "string" && d.deferredReviewOutcome.trim().length > 0),
  );
}

export async function deferProactiveDeliveryForQuietWindowInTx(
  tx: Tx, input: { recKey: string; now: number; quietEndsAt?: number | null },
): Promise<boolean> {
  const [doc, deliveryDoc, stateDoc] = await Promise.all([tx.doc(WorkContinuityDoc), tx.doc(ProactiveDeliveryDoc), tx.doc(KuloStateDoc)]);
  ensureWorkContinuityState(doc); ensureProactiveDeliveryState(deliveryDoc);
  const rec = deliveryDoc.records[input.recKey];
  if (!rec || rec.disposition === "wake_owner" || rec.reviewOutcome === "cancelled" || ((rec.deliveryStatus === "published" || Boolean(rec.publicationRef)) && !rec.notificationPending)) return false;
  const effNow = Math.max(input.now, rec.updatedAt ?? 0, rec.createdAt ?? 0);
  if (rec.deliveryStatus === "published" || Boolean(rec.publicationRef)) {
    if (rec.publicationRef) rec.deliveryStatus = "published";
    rec.outcomeReason = "quiet_hours_deferred";
    rec.updatedAt = effNow;
    return true;
  }
  Object.assign(rec, { deliveryStatus: "deferred" as const, reviewOutcome: "prepared" as const, outcomeReason: "quiet_hours_deferred", updatedAt: effNow });
  delete rec.notificationPending; delete rec.compensatedAt;
  let linkedFound = false, linkedChanged = false;
  for (const c of Object.values(doc.commitments)) {
    if (c.deliveryRecordKey === input.recKey && isCommitmentOwed(c)) {
      const nextDue = input.quietEndsAt ?? c.dueAt;
      if (c.status !== "deferred" || c.dueAt !== nextDue) {
        c.status = "deferred"; c.dueAt = nextDue; c.updatedAt = Math.max(c.updatedAt ?? 0, effNow); linkedChanged = true;
      }
      linkedFound = true;
    }
  }
  const defDisp = (rec as { deferredDisposition?: unknown }).deferredDisposition;
  if (!linkedFound && rec.track === "requested" && (defDisp !== "attach_next" || rec.preExistingOwed)) {
    recordWorkCommitmentInDoc(doc, {
      topicId: rec.target, conversationId: rec.conversationId, projectId: stateDoc.topics?.[rec.target]?.projectId, actor: "kulo",
      summary: rec.summary || rec.title, epistemic: "confirmed",
      evidenceRefs: rec.ruleIds.length ? rec.ruleIds.map((r) => `watch:${r}`) : [`wake:${rec.wakeId}`],
      recordedAt: rec.createdAt, dueAt: input.quietEndsAt ?? undefined, status: "deferred", deliveryRecordKey: rec.key, now: effNow,
    });
  } else if (linkedChanged) doc.revision++;
  return true;
}

export function hasDeferredQuietObligations(
  contSnap: Readonly<{ commitments?: Record<string, WorkCommitmentRecord> }> | undefined,
  delivSnap: Readonly<{ records?: Record<string, ProactiveDeliveryRecord> }> | undefined,
): boolean {
  return Object.values(contSnap?.commitments ?? {}).some((c) => c.status === "deferred" && c.actor === "kulo")
    || Object.values(delivSnap?.records ?? {}).some((r) => r.disposition !== "wake_owner" && r.reviewOutcome !== "cancelled"
      && (r.deliveryStatus === "deferred" || (r.notificationPending === true && r.notifiedAt === undefined && r.outcomeReason === "quiet_hours_deferred")));
}

export async function inspectDeferredQuietWakeScheduleInTx(
  tx: Tx, input: { now: number; quietHours?: AssistantQuietHours; proactivePreferencesText?: string; ledgerDbPath?: string },
): Promise<{ hasDue: boolean; nextWakeAt: number | null }> {
  const [doc, asstDoc, stateDoc, deliveryDoc] = await Promise.all([
    tx.doc(WorkContinuityDoc), tx.doc(AssistantDoc), tx.doc(KuloStateDoc), tx.doc(ProactiveDeliveryDoc),
  ]);
  ensureWorkContinuityState(doc); ensureAssistantState(asstDoc); ensureProactiveDeliveryState(deliveryDoc);
  const qh = input.quietHours ?? asstDoc.quietHours, seenDeliv = new Set<string>();
  let hasDue = false, earliest: number | null = null;
  const noteWake = (at: number | null) => { if (at !== null) earliest = earliest === null ? at : Math.min(earliest, at); };
  for (const c of Object.values(doc.commitments)) {
    if (c.status !== "deferred" || c.actor !== "kulo") continue;
    if (c.deliveryRecordKey) seenDeliv.add(c.deliveryRecordKey);
    const linked = c.deliveryRecordKey ? deliveryDoc.records[c.deliveryRecordKey] : undefined, topic = stateDoc.topics?.[c.topicId];
    if (linked?.disposition === "wake_owner") continue;
    if (linked?.outcomeReason !== "quiet_hours_deferred" && c.dueAt !== undefined && c.dueAt > input.now) { noteWake(c.dueAt); continue; }
    const { text: prefsText } = await resolveProactivePreferencesTextInTx(tx, {
      explicitText: input.proactivePreferencesText, ledgerDbPath: input.ledgerDbPath, projectId: c.projectId ?? topic?.projectId,
    });
    const floorAt = Math.max(c.updatedAt, linked?.updatedAt ?? 0, linked?.createdAt ?? 0);
    const isWatchExempt = linked ? hasAuthorizedQuietExemptRecordedRule(asstDoc, linked, c.topicId, Math.max(input.now, floorAt)) : false;
    const eff = evaluateEffectiveQuietWindow({
      nowMs: input.now, quietHours: qh, proactivePreferencesText: prefsText, isCritical: linked?.isCritical, isWatchRule: isWatchExempt, timezone: qh?.timezone,
    });
    if (!linked?.isCritical && input.now < floorAt) {
      noteWake(Math.max(c.dueAt ?? 0, floorAt, eff.nextEffectiveWakeAt ?? 0)); continue;
    }
    if (!eff.quiet) hasDue = true; else noteWake(eff.nextEffectiveWakeAt);
  }
  for (const rec of Object.values(deliveryDoc.records)) {
    const isQuietDeferredRec = rec.deliveryStatus === "deferred"
      || (rec.notificationPending === true && rec.notifiedAt === undefined && rec.outcomeReason === "quiet_hours_deferred");
    if (!isQuietDeferredRec || rec.disposition === "wake_owner" || rec.reviewOutcome === "cancelled" || seenDeliv.has(rec.key)) continue;
    const { text: prefsText } = await resolveProactivePreferencesTextInTx(tx, {
      explicitText: input.proactivePreferencesText, ledgerDbPath: input.ledgerDbPath, projectId: stateDoc.topics?.[rec.target]?.projectId,
    });
    const floorAt = Math.max(rec.updatedAt ?? 0, rec.createdAt ?? 0);
    const isWatchExempt = hasAuthorizedQuietExemptRecordedRule(asstDoc, rec, rec.target, Math.max(input.now, floorAt));
    const eff = evaluateEffectiveQuietWindow({
      nowMs: input.now, quietHours: qh, proactivePreferencesText: prefsText, isCritical: rec.isCritical, isWatchRule: isWatchExempt, timezone: qh?.timezone,
    });
    if (!rec.isCritical && input.now < floorAt) { noteWake(Math.max(floorAt, eff.nextEffectiveWakeAt ?? 0)); continue; }
    if (!eff.quiet) hasDue = true; else noteWake(eff.nextEffectiveWakeAt);
  }
  return { hasDue, nextWakeAt: earliest };
}

export async function drainDeferredQuietHoursObligationsInTx(
  tx: Tx, input: { now: number; quietHours?: AssistantQuietHours; topicId?: string; proactivePreferencesText?: string; ledgerDbPath?: string },
): Promise<{ stillQuiet: boolean; drained: Array<{ commitment: WorkCommitmentRecord; delivery?: ProactiveDeliveryRecord }>; cancelledIds: string[] }> {
  const [doc, asstDoc, stateDoc, deliveryDoc] = await Promise.all([
    tx.doc(WorkContinuityDoc), tx.doc(AssistantDoc), tx.doc(KuloStateDoc), tx.doc(ProactiveDeliveryDoc),
  ]);
  ensureWorkContinuityState(doc); ensureAssistantState(asstDoc); ensureProactiveDeliveryState(deliveryDoc);
  const qh = input.quietHours ?? asstDoc.quietHours, seenDeliv = new Set<string>();
  const drained: Array<{ commitment: WorkCommitmentRecord; delivery?: ProactiveDeliveryRecord }> = [], cancelledIds: string[] = [];
  let dirty = false, deferredByQuiet = false;
  for (const c of Object.values(doc.commitments)) {
    if (c.status !== "deferred" || c.actor !== "kulo" || (input.topicId && c.topicId !== input.topicId)) continue;
    if (c.deliveryRecordKey) seenDeliv.add(c.deliveryRecordKey);
    const linked = c.deliveryRecordKey ? deliveryDoc.records[c.deliveryRecordKey] : undefined, topic = stateDoc.topics?.[c.topicId];
    if (linked?.disposition === "wake_owner") continue;
    if (linked?.outcomeReason !== "quiet_hours_deferred" && c.dueAt !== undefined && c.dueAt > input.now) continue;
    const { text: prefsText } = await resolveProactivePreferencesTextInTx(tx, {
      explicitText: input.proactivePreferencesText, ledgerDbPath: input.ledgerDbPath, projectId: c.projectId ?? topic?.projectId,
    });
    const floorAt = Math.max(c.updatedAt, linked?.updatedAt ?? 0, linked?.createdAt ?? 0);
    if (!linked?.isCritical && input.now < floorAt) { deferredByQuiet = true; continue; }
    const effNow = Math.max(input.now, floorAt);
    const hasWatchRef = Boolean(linked?.ruleIds.length || c.evidenceRefs.some((r) => r.startsWith("watch:")));
    const track = linked?.track ?? (hasWatchRef ? "requested" : "unrequested");
    const isWatchExempt = linked ? hasAuthorizedQuietExemptRecordedRule(asstDoc, linked, c.topicId, effNow) : false;
    const nowQuiet = evaluateEffectiveQuietWindow({
      nowMs: input.now, quietHours: qh, proactivePreferencesText: prefsText,
      isCritical: linked?.isCritical, isWatchRule: isWatchExempt, timezone: qh?.timezone,
    });
    const effQuiet = effNow === input.now ? nowQuiet : evaluateEffectiveQuietWindow({
      nowMs: effNow, quietHours: qh, proactivePreferencesText: prefsText,
      isCritical: linked?.isCritical, isWatchRule: isWatchExempt, timezone: qh?.timezone,
    });
    if (nowQuiet.quiet || effQuiet.quiet) {
      const nextDue = Math.max(nowQuiet.nextEffectiveWakeAt ?? 0, effQuiet.nextEffectiveWakeAt ?? 0) || undefined;
      if (nextDue && c.dueAt !== nextDue) { c.dueAt = nextDue; dirty = true; }
      deferredByQuiet = true; continue;
    }
    const prefEval = evaluateProactivePreferencesText(prefsText, {
      track, isCritical: linked?.isCritical, topicId: c.topicId, topicTitle: topic?.title,
      sourceApp: linked?.sourceApp, title: linked?.title, summary: c.summary, nowMs: effNow, timezone: qh?.timezone,
    });
    const srcOff = Boolean(linked && !isAssistantAppActive(asstDoc, linked.sourceApp));
    const goalCancelled = Boolean(c.goalId && doc.goals[c.goalId]?.status === "cancelled");
    const prefSuppressed = !prefEval.allowed && prefEval.action !== "defer_quiet_hours";
    const isRuleRevoked = (rid: string): boolean => {
      const r = asstDoc.watchRules?.find((x) => x.id === rid);
      if (!r || (r.targetTopicId ?? "root") !== c.topicId || r.plan?.cancelledAt || r.plan?.pauseReason) return true;
      if (linked?.ruleVersions?.[rid] && computeWatchRuleVersion(r) !== linked.ruleVersions[rid]) return true;
      if (r.status === "triggered" && (r.lastTriggeredAt ?? linked?.createdAt ?? 0) <= (r.expiresAt ?? Infinity)) return false;
      return r.status !== "active" || (r.expiresAt !== undefined && r.expiresAt <= effNow);
    };
    const allRulesRevoked = Boolean(linked?.ruleIds.length && linked.ruleIds.every(isRuleRevoked));
    const revoked = Boolean(
      prefSuppressed || goalCancelled
      || (topic && (topic.deletedAt !== undefined || topic.archivedFromRoot || topic.archived || Number(topic.conversationId) !== c.conversationId))
      || linked?.reviewOutcome === "cancelled" || srcOff || allRulesRevoked
      || (linked?.authEpoch && linked.authEpoch !== computeProactiveAuthEpoch(asstDoc, stateDoc, c.topicId, linked.sourceApp)),
    );
    if (revoked) {
      Object.assign(c, { status: "cancelled" as const, updatedAt: effNow });
      if (linked && linked.reviewOutcome !== "cancelled") {
        await settleProactiveDeliveryInTx(tx, linked.key, {
          reviewOutcome: "cancelled", disposition: "record", deliveryStatus: "none",
          outcomeReason: prefSuppressed ? (prefEval.reason ?? "proactive_preferences_suppressed") : "deferred_obligation_revoked", now: effNow,
        });
      }
      cancelledIds.push(c.id); dirty = true; continue;
    }
    const isDeferredAttachDraft = Boolean(linked && hasPersistedDeferredBackstageDraft(linked)
      && (linked as { deferredDisposition?: unknown }).deferredDisposition === "attach_next" && !linked.preExistingOwed);
    Object.assign(c, { status: isDeferredAttachDraft ? ("fulfilled" as const) : ("owed" as const), updatedAt: effNow });
    if (linked && (linked.deliveryStatus === "published" || Boolean(linked.publicationRef))) {
      if (linked.publicationRef) linked.deliveryStatus = "published";
      if (linked.outcomeReason === "quiet_hours_deferred") linked.outcomeReason = "offline_deferred";
      if (linked.notifiedAt === undefined) linked.notificationPending = true;
      linked.updatedAt = effNow;
    } else if (linked) {
      if (linked.ruleIds.length > 1) {
        const activeRuleIds = linked.ruleIds.filter((rid) => !isRuleRevoked(rid));
        if (activeRuleIds.length > 0 && activeRuleIds.length < linked.ruleIds.length) linked.ruleIds = activeRuleIds;
      }
      delete linked.compensatedAt;
      const nextStatus = linked.track === "requested" || linked.preExistingOwed ? ("owed" as const) : ("none" as const);
      Object.assign(linked, { deliveryStatus: nextStatus, reviewOutcome: "pending" as const, outcomeReason: "quiet_hours_resumed", updatedAt: effNow });
    }
    drained.push(compact({ commitment: clone(c), delivery: linked ? clone(linked) : undefined }));
    dirty = true;
  }
  for (const rec of Object.values(deliveryDoc.records)) {
    const isPubQuietDeferred = (rec.deliveryStatus === "published" || Boolean(rec.publicationRef))
      && rec.notificationPending === true && rec.notifiedAt === undefined && rec.outcomeReason === "quiet_hours_deferred";
    if ((rec.deliveryStatus !== "deferred" && !isPubQuietDeferred) || rec.disposition === "wake_owner" || rec.reviewOutcome === "cancelled" || seenDeliv.has(rec.key) || (input.topicId && rec.target !== input.topicId)) continue;
    const { text: prefsText } = await resolveProactivePreferencesTextInTx(tx, {
      explicitText: input.proactivePreferencesText, ledgerDbPath: input.ledgerDbPath, projectId: stateDoc.topics?.[rec.target]?.projectId,
    });
    const floorAt = Math.max(rec.updatedAt ?? 0, rec.createdAt ?? 0);
    if (!rec.isCritical && input.now < floorAt) { deferredByQuiet = true; continue; }
    const effNow = Math.max(input.now, floorAt);
    const isWatchExempt = hasAuthorizedQuietExemptRecordedRule(asstDoc, rec, rec.target, effNow);
    const nowQuiet = evaluateEffectiveQuietWindow({ nowMs: input.now, quietHours: qh, proactivePreferencesText: prefsText, isCritical: rec.isCritical, isWatchRule: isWatchExempt, timezone: qh?.timezone });
    const effQuiet = effNow === input.now ? nowQuiet : evaluateEffectiveQuietWindow({ nowMs: effNow, quietHours: qh, proactivePreferencesText: prefsText, isCritical: rec.isCritical, isWatchRule: isWatchExempt, timezone: qh?.timezone });
    if (nowQuiet.quiet || effQuiet.quiet) { deferredByQuiet = true; continue; }
    if (isPubQuietDeferred) {
      if (rec.publicationRef) rec.deliveryStatus = "published";
      rec.outcomeReason = "offline_deferred";
      rec.notificationPending = true;
      rec.updatedAt = effNow;
      continue;
    }
    delete rec.compensatedAt;
    const nextStatus = rec.track === "requested" || rec.preExistingOwed ? ("owed" as const) : ("none" as const);
    Object.assign(rec, { deliveryStatus: nextStatus, reviewOutcome: "pending" as const, outcomeReason: "quiet_hours_resumed", updatedAt: effNow });
  }
  if (dirty) doc.revision++;
  const defaultQuietNow = evaluateEffectiveQuietWindow({ nowMs: input.now, quietHours: qh, timezone: qh?.timezone }).quiet;
  return { stillQuiet: (deferredByQuiet || defaultQuietNow) && !drained.length && !cancelledIds.length, drained, cancelledIds };
}

export async function scheduleCheckBackInTx(tx: Tx, input: ScheduleCheckBackInput): Promise<CheckBackRecord> {
  const [cont, st, asst, handoff] = await Promise.all([
    tx.doc(WorkContinuityDoc), tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(WorkHandoffDoc),
  ]);
  ensureWorkHandoffState(handoff);
  return confirmCheckBack(scheduleCheckBackInDoc(cont, input, { stateDoc: st, asstDoc: asst, grants: handoff.grants }), cont, asst.quietHours);
}

export async function rescheduleCheckBackInTx(
  tx: Tx,
  input: {
    id: string; dueAt: number; now?: number;
    caller?: ScheduleCaller; conversationId?: number;
    expectedRevision?: number; expectedGeneration?: number;
  },
): Promise<CheckBackRecord> {
  const [cont, st, asst, handoff] = await Promise.all([
    tx.doc(WorkContinuityDoc), tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(WorkHandoffDoc),
  ]);
  ensureWorkContinuityState(cont); ensureWorkHandoffState(handoff);
  const cb = cont.checkBacks[input.id];
  if (!cb) throw new KuloHttpError(404, "check_back_not_found", "单次复查任务不存在。");
  const caller = input.caller ?? (input.conversationId !== undefined
    ? resolveScheduleCallerFromState(st, { conversationId: input.conversationId, isAutomaticTurn: false })
    : undefined);
  if (!caller || caller.isAutomaticTurn || caller.isWorker || !caller.topicId
      || !canCallerControlCheckBackInDocs(st, asst, handoff.grants, caller, cont, cb)) {
    throw scheduleAuthorityDenied("当前会话无权改期该单次复查任务。");
  }
  if (input.expectedRevision === undefined && input.expectedGeneration === undefined) {
    throw new KuloHttpError(409, "check_back_version_required", "改期单次复查必须提供 expectedRevision 或 expectedGeneration 核验旧记录版本。");
  }
  const record = rescheduleCheckBackInDoc(cont, { ...input, pendingWakes: handoff.pendingWakes as PendingWakesMutableMap | undefined });
  return confirmCheckBack(record, cont, asst.quietHours);
}

export async function controlCheckBackInTx(
  tx: Tx, input: { id: string; action: Extract<OngoingTaskAction, "pause" | "resume" | "cancel" | "archive" | "restore" | "reschedule">; at?: number; pauseReason?: string; now?: number; expectedRevision?: number; expectedGeneration?: number },
): Promise<CheckBackRecord> {
  const [cont, handoff] = await Promise.all([tx.doc(WorkContinuityDoc), tx.doc(WorkHandoffDoc)]);
  ensureWorkHandoffState(handoff);
  const record = controlCheckBackInDoc(cont, { ...input, pendingWakes: handoff.pendingWakes as PendingWakesMutableMap | undefined });
  return confirmCheckBack(record, cont, (await tx.doc(AssistantDoc)).quietHours, input.action);
}

export async function claimCheckBackInTx(tx: Tx, input: Omit<ClaimCheckBackInput, "asstDoc" | "grants" | "pendingWakes">): Promise<ClaimCheckBackResult> {
  const [cont, st, asst, handoff] = await Promise.all([tx.doc(WorkContinuityDoc), tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(WorkHandoffDoc)]);
  ensureWorkHandoffState(handoff);
  return claimCheckBackInDoc(cont, st, { ...input, asstDoc: asst, grants: handoff.grants, pendingWakes: handoff.pendingWakes as PendingWakesMutableMap | undefined });
}

export const claimCheckBack = (harness: Harness, input: Omit<ClaimCheckBackInput, "asstDoc" | "grants" | "pendingWakes">, ctx: Context = BG) =>
  harness.commit((tx) => claimCheckBackInTx(tx, input), ctx);

export async function verifyClaimedCheckBackBeforeDispatchInTx(tx: Tx, input: { id: string; expectedGeneration: number; now: number }): Promise<VerifyClaimedCheckBackResult> {
  const [cont, st, asst, handoff] = await Promise.all([tx.doc(WorkContinuityDoc), tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(WorkHandoffDoc)]);
  ensureWorkHandoffState(handoff);
  return verifyClaimedCheckBackBeforeDispatchInDocs(cont, st, asst, handoff.grants, { ...input, pendingWakes: handoff.pendingWakes as PendingWakesMutableMap | undefined });
}

export async function invalidateClaimedCheckBackInTx(tx: Tx, input: { id: string; expectedGeneration: number; outcome: string; now: number }): Promise<CheckBackRecord | null> {
  const [cont, handoff] = await Promise.all([tx.doc(WorkContinuityDoc), tx.doc(WorkHandoffDoc)]);
  ensureWorkHandoffState(handoff);
  return invalidateClaimedCheckBackInDoc(cont, { ...input, pendingWakes: handoff.pendingWakes as PendingWakesMutableMap | undefined });
}

export async function completeCheckBackInTx(tx: Tx, input: { id: string; expectedGeneration: number; outcome?: string; now?: number }): Promise<CheckBackRecord | null> {
  const [cont, st, asst, handoff] = await Promise.all([tx.doc(WorkContinuityDoc), tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(WorkHandoffDoc)]);
  ensureWorkHandoffState(handoff);
  return completeCheckBackInDoc(cont, { ...input, stateDoc: st, asstDoc: asst, grants: handoff.grants, pendingWakes: handoff.pendingWakes as PendingWakesMutableMap | undefined });
}

export const recoverCheckBacksInTx = async (tx: Tx, now: number): Promise<{ due: CheckBackRecord[]; upcoming: CheckBackRecord[]; interruptedClaimed: CheckBackRecord[] }> =>
  recoverCheckBacksInDoc(await tx.doc(WorkContinuityDoc), await tx.doc(KuloStateDoc), now);
export const collectDueCheckBacksInTx = async (tx: Tx, now: number): Promise<CheckBackRecord[]> => (await recoverCheckBacksInTx(tx, now)).due;

export async function queryAuthorizedAgendaInTx(
  tx: Tx, callerOrInput: ScheduleCaller | ({ caller: ScheduleCaller } & QueryAuthorizedAgendaOptions), opts?: QueryAuthorizedAgendaOptions,
): Promise<AuthorizedAgendaView> {
  const caller = "caller" in callerOrInput ? callerOrInput.caller : callerOrInput;
  const options: QueryAuthorizedAgendaOptions = "caller" in callerOrInput ? callerOrInput : (opts ?? {});
  const [continuity, stateDoc, asstDoc, checkinsDoc, handoffDoc, personal] = await Promise.all([
    tx.doc(WorkContinuityDoc), tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(KuloMainCheckinsDoc), tx.doc(WorkHandoffDoc), tx.doc(PersonalityDoc),
  ]);
  ensureWorkContinuityState(continuity); ensureWorkHandoffState(handoffDoc);
  return buildAuthorizedAgendaFromDocs({
    continuity, stateDoc, asstDoc, checkins: checkinsDoc.checkins, grants: handoffDoc.grants, caller, options,
    hasTombstone: (raw, pid) => Boolean(findMatchingForgottenTerm(raw, forgottenForScope(personal, pid))),
  });
}

async function resolveLiveContinuityCaller(harness: Harness, cid: number, explicitCaller: ScheduleCaller | undefined, ctx: Context) {
  const conv = await harness.conversation(cid as ConversationId, ctx).catch(() => undefined);
  const page = conv ? await conv.entries({ order: "descending" }, 40, undefined, ctx).catch(() => undefined) : undefined;
  const isAuto = page?.items.length ? detectAutomaticTurnFromDescendingEntries(page.items) : false;
  const userEntry = !isAuto ? page?.items.find((e) => (KuloUserEntry.is(e) || UserEntry.is(e)) && !isAutomaticScheduleTurnEntry(e)) : undefined;
  const st = await harness.snapshot(KuloStateDoc, ctx);
  return {
    caller: explicitCaller ?? resolveScheduleCallerFromState(st, { conversationId: cid, isAutomaticTurn: isAuto }),
    userText: userEntry ? extractUserEntryPlainText(userEntry).trim() : "",
  };
}

export async function createAuthorizedGoal(
  harness: Harness,
  input: Omit<CreateGoalInput, "topicId" | "conversationId" | "userWords"> & { conversationId: number; topicId?: string; userWords?: string; caller?: ScheduleCaller; onCheckBackScheduleChanged?: CheckBackScheduleListener },
  ctx: Context = BG,
): Promise<GoalRecord> {
  const { caller, userText } = await resolveLiveContinuityCaller(harness, input.conversationId, input.caller, ctx);
  if (caller.isAutomaticTurn || caller.isWorker || !caller.topicId) throw scheduleAuthorityDenied("仅允许在真实前台用户回合创建长期目标（Goal）。");
  const goal = await harness.commit(async (tx) => {
    const [cont, st, asst, handoff] = await Promise.all([tx.doc(WorkContinuityDoc), tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(WorkHandoffDoc)]);
    ensureWorkHandoffState(handoff);
    return authorizeCreateGoalInDocs(cont, st, asst, caller, input, userText, handoff.grants);
  }, ctx);
  await notifyCheckBackScheduleChanged(harness, input.onCheckBackScheduleChanged, ctx);
  return goal;
}
export async function scheduleAuthorizedCheckBack(
  harness: Harness,
  input: Omit<ScheduleCheckBackInput, "topicId" | "conversationId"> & { conversationId: number; topicId?: string; caller?: ScheduleCaller; onCheckBackScheduleChanged?: CheckBackScheduleListener },
  ctx: Context = BG,
): Promise<CheckBackRecord> {
  const { caller } = await resolveLiveContinuityCaller(harness, input.conversationId, input.caller, ctx);
  if (caller.isAutomaticTurn || caller.isWorker || !caller.topicId) throw scheduleAuthorityDenied("仅允许在真实前台用户回合预约单次复查（check_back）。");
  const record = await harness.commit(async (tx) => {
    const [cont, st, asst, handoff] = await Promise.all([tx.doc(WorkContinuityDoc), tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(WorkHandoffDoc)]);
    ensureWorkHandoffState(handoff);
    const cb = authorizeScheduleCheckBackInDocs(cont, st, asst, handoff.grants, caller, input);
    return confirmCheckBack(cb, cont, asst.quietHours);
  }, ctx);
  await notifyCheckBackScheduleChanged(harness, input.onCheckBackScheduleChanged, ctx);
  return record;
}
export async function controlAuthorizedCheckBack(
  harness: Harness,
  input: { conversationId: number; id: string; action: Extract<OngoingTaskAction, "pause" | "resume" | "cancel" | "archive" | "restore" | "reschedule">; at?: number; now?: number; expectedRevision?: number; expectedGeneration?: number; caller?: ScheduleCaller; onCheckBackScheduleChanged?: CheckBackScheduleListener },
  ctx: Context = BG,
): Promise<CheckBackRecord> {
  const { caller } = await resolveLiveContinuityCaller(harness, input.conversationId, input.caller, ctx);
  if (caller.isAutomaticTurn || caller.isWorker || !caller.topicId) throw scheduleAuthorityDenied("自动回合或后台工单禁止修改单次复查计划。");
  const record = await harness.commit(async (tx) => {
    const [cont, st, asst, handoff] = await Promise.all([tx.doc(WorkContinuityDoc), tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(WorkHandoffDoc)]);
    ensureWorkHandoffState(handoff);
    const cb = authorizeControlCheckBackInDocs(cont, st, asst, handoff.grants, caller, { ...input, pendingWakes: handoff.pendingWakes as PendingWakesMutableMap | undefined });
    return confirmCheckBack(cb, cont, asst.quietHours, input.action);
  }, ctx);
  await notifyCheckBackScheduleChanged(harness, input.onCheckBackScheduleChanged, ctx);
  return record;
}

export async function queryAuthorizedAgenda(
  harness: Harness, input: ({ conversationId: number; caller?: ScheduleCaller } & QueryAuthorizedAgendaOptions), ctx: Context = BG,
): Promise<AuthorizedAgendaView> {
  const { caller } = await resolveLiveContinuityCaller(harness, input.conversationId, input.caller, ctx);
  return harness.commit((tx) => queryAuthorizedAgendaInTx(tx, { caller, now: input.now, includeCompleted: input.includeCompleted, projectId: input.projectId }), ctx);
}
