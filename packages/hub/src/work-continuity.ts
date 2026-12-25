import path from "node:path";
import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import type { EntryId, Harness, Tx } from "@earendil-works/pi-durable";
import type { AssistantQuietHours, AssistantWatchRule, IdentitySaved, IdentityVersion, OngoingTaskAction, TicketRecord } from "@kulo/protocol";
import { computeWatchRuleVersion } from "./assistant-matter.js";
import { AssistantDoc, ensureAssistantState, isAssistantAppActive, recordWatchRulesTriggeredInDoc } from "./assistant-state.js";
import { KuloHttpError } from "./core/errors.js";
import { compact } from "./core/validation.js";
import {
  evaluateProactivePreferencesText, getLatestProactivePreferencesDirectorySnapshot,
  isUneditedIdentityPlaceholder, PROACTIVE_PREFERENCES_FILE, readIdentityContext, type KuloIdentityFiles,
  type ProactivePreferenceCandidate, type ProactivePreferenceEvaluation,
} from "./identity-files.js";
import { watchSources } from "./ongoing-plan.js";
import { forgottenForScope, PersonalityDoc } from "./personality-doc.js";
import { findMatchingForgottenTerm, relationshipForModel } from "./personality.js";
import {
  admitProactiveDeliveryInTx, allocateProactiveGenerationInTx, computeProactiveAuthEpoch,
  ensureProactiveDeliveryState, ProactiveDeliveryDoc, settleProactiveDeliveryInTx, type ProactiveDeliveryRecord,
} from "./proactive-delivery.js";
import { KuloMainCheckinsDoc } from "./recurring-calendar.js";
import {
  canInspectScheduleTarget, evaluateCrossAgentWorkAuthority,
  type CrossAgentWorkCaller, type ScheduleCaller, type WorkAuthorityGrant,
} from "./schedule-authority.js";
import { KuloSettingsDoc, resolveEffectiveIdentityDir } from "./settings.js";
import { isTicketUnfinished, KuloStateDoc } from "./state.js";
import { ContentPublicationEntry } from "./ui-cards.js";
import {
  advanceCheckBackGenerationInDoc, appendGoalCheckpointInDoc, applyGoalAuthorityGrantInDoc,
  bumpProactivePreferencesRevisionInDoc, cloneContinuity as clone, computeQuietHoursEndAfter,
  controlCheckBackInDoc, createGoalInDoc, ensureWorkContinuityState, isCommitmentOwed, isWithinQuietHours,
  projectCrossAgentGoalSummary, projectCrossAgentTicketSummary, recordDecisionBasisInDoc,
  recordWorkCommitmentInDoc, redactContinuitySummary as redactSummary, reqContinuityText as reqText,
  rescheduleCheckBackInDoc, resolveRecordTopicId, scheduleCheckBackInDoc, updateGoalStatusInDoc, WorkContinuityDoc,
  type AgendaSummaryItem, type AuthorizedAgendaView, type CheckBackClaimant, type CheckBackRecord,
  type ClaimCheckBackResult, type CreateGoalInput, type DecisionBasisRecord, type GoalRecord, type GoalStatus,
  type QueryAuthorizedAgendaOptions, type RecordDecisionBasisInput, type RecordWorkCommitmentInput,
  type ScheduleCheckBackInput, type WorkCommitmentRecord, type WorkCommitmentStatus,
} from "./work-continuity-doc.js";
import { ensureWorkHandoffState, getWorkAuthorityGrantInTx, WorkHandoffDoc, type WorkHandoffDurableState } from "./work-handoff.js";
export * from "./work-continuity-doc.js";

const PUB_REF_RE = /^pub:([1-9]\d*):([1-9]\d*)$/;

export const createGoalInTx = async (tx: Tx, input: CreateGoalInput): Promise<GoalRecord> =>
  createGoalInDoc(await tx.doc(WorkContinuityDoc), await tx.doc(KuloStateDoc), await tx.doc(AssistantDoc), input);

export async function syncGoalAuthorityFromGrantInTx(
  tx: Tx, input: { goalId?: string; targetKey?: string; grant?: WorkAuthorityGrant; now?: number },
): Promise<GoalRecord | null> {
  const continuity = await tx.doc(WorkContinuityDoc); ensureWorkContinuityState(continuity);
  const key = input.grant?.targetKey ?? input.targetKey ?? (input.goalId ? `goal:${input.goalId}` : undefined);
  const grant = input.grant ?? (key ? await getWorkAuthorityGrantInTx(tx, key) : undefined) ?? (input.goalId ? await getWorkAuthorityGrantInTx(tx, input.goalId) : undefined);
  if (!grant) return null;
  const synced = applyGoalAuthorityGrantInDoc(continuity, grant, input.now ?? grant.updatedAt);
  return synced ? clone(synced) : null;
}

export const appendGoalCheckpointInTx = async (
  tx: Tx,
  input: { goalId: string; id?: string; summary: string; assetId?: string; madeProgress?: boolean; researchOutputFingerprint?: string; status?: GoalStatus; expectedGeneration?: number; expectedAuthEpoch?: string; actorId?: string; now?: number },
): Promise<GoalRecord> => appendGoalCheckpointInDoc(await tx.doc(WorkContinuityDoc), input);

export const updateGoalStatusInTx = async (
  tx: Tx,
  input: { goalId: string; status: GoalStatus; bumpGeneration?: boolean; authEpoch?: string; expectedGeneration?: number; expectedAuthEpoch?: string; actorId?: string; now?: number },
): Promise<GoalRecord> => updateGoalStatusInDoc(await tx.doc(WorkContinuityDoc), input);

export const recordDecisionBasisInTx = async (tx: Tx, input: RecordDecisionBasisInput): Promise<DecisionBasisRecord> =>
  recordDecisionBasisInDoc(await tx.doc(WorkContinuityDoc), input);

export async function reviewDecisionBasisInTx(
  tx: Tx, input: { id: string; status: "challenged" | "revised"; revisedBy?: string; replacement?: Omit<RecordDecisionBasisInput, "topicId" | "conversationId" | "goalId">; now?: number },
): Promise<{ previous: DecisionBasisRecord; replacement?: DecisionBasisRecord }> {
  const doc = await tx.doc(WorkContinuityDoc); ensureWorkContinuityState(doc);
  const cur = doc.decisionBases[input.id];
  if (!cur) throw new KuloHttpError(404, "decision_basis_not_found", "决定依据不存在。");
  const now = input.now ?? Date.now();
  const replacement = input.status === "revised" && input.replacement
    ? recordDecisionBasisInDoc(doc, { ...input.replacement, goalId: cur.goalId, topicId: cur.topicId, conversationId: cur.conversationId, now }) : undefined;
  cur.status = input.status;
  if (replacement?.id || input.revisedBy?.trim()) cur.revisedBy = replacement?.id ?? input.revisedBy!.trim();
  cur.updatedAt = now; doc.revision++;
  return compact({ previous: clone(cur), replacement });
}

export const recordWorkCommitmentInTx = async (tx: Tx, input: RecordWorkCommitmentInput): Promise<WorkCommitmentRecord> =>
  recordWorkCommitmentInDoc(await tx.doc(WorkContinuityDoc), input);

async function isVerifiedPublicationRefInTx(tx: Tx, conversationId: number, ref: string | undefined): Promise<boolean> {
  const m = ref ? PUB_REF_RE.exec(ref.trim()) : null;
  if (!m || Number(m[1]) !== conversationId) return false;
  const entry = await tx.entry(Number(m[2]) as EntryId);
  return Boolean(entry && Number(entry.conversationId) === conversationId && ContentPublicationEntry.is(entry));
}

export async function settleWorkCommitmentInTx(
  tx: Tx, input: { id: string; status: WorkCommitmentStatus; publicationRef?: string; outcomeReason?: string; now?: number },
): Promise<WorkCommitmentRecord> {
  const [doc, deliveryDoc] = await Promise.all([tx.doc(WorkContinuityDoc), tx.doc(ProactiveDeliveryDoc)]);
  ensureWorkContinuityState(doc); ensureProactiveDeliveryState(deliveryDoc);
  const rec = doc.commitments[input.id];
  if (!rec) throw new KuloHttpError(404, "commitment_not_found", "承诺记录不存在。");
  const linked = rec.deliveryRecordKey ? deliveryDoc.records[rec.deliveryRecordKey] : undefined;
  if (rec.actor === "kulo" && input.status === "fulfilled") {
    const pubOk = await isVerifiedPublicationRefInTx(tx, rec.conversationId, input.publicationRef ?? linked?.publicationRef);
    const notifOk = input.publicationRef === undefined && Boolean(
      linked && linked.conversationId === rec.conversationId && linked.reviewOutcome !== "cancelled"
      && !linked.notificationPending && typeof linked.notifiedAt === "number" && Number.isFinite(linked.notifiedAt) && linked.notifiedAt > 0,
    );
    if ((!pubOk && !notifOk) || (linked && linked.conversationId !== rec.conversationId)) {
      throw new KuloHttpError(409, "unverified_commitment_fulfillment", "缺少真实发布凭据或已确认通知收据，拒绝虚假结清承诺。");
    }
  }
  const now = input.now ?? Date.now();
  rec.status = input.status; rec.updatedAt = now;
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

export interface SettleFiniteWatchHitInput {
  ruleId: string; now: number; wakeId?: string; goalId?: string; topicId?: string; conversationId?: number;
  projectId?: string | null; situationId?: string; situationKey?: string; sourceApp?: string; sourceLabel?: string;
  title: string; summary: string; evidenceRefs?: readonly string[]; sourceEventIds?: readonly string[];
  isCritical?: boolean; quietHours?: AssistantQuietHours;
}
export type SettleFiniteWatchHitResult =
  | { settled: true; quietDeferred: boolean; quietEndsAt?: number; rule: AssistantWatchRule; commitment: WorkCommitmentRecord; delivery: ProactiveDeliveryRecord }
  | { settled: false; reason: "rule_not_found" | "rule_inactive" | "already_triggered" | "not_finite_watch" };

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
  const qh = input.quietHours ?? asstDoc.quietHours;
  const quietDeferred = !input.isCritical && qh?.allowWatchRules !== true && isWithinQuietHours(qh, input.now);
  const quietEndsAt = quietDeferred ? (computeQuietHoursEndAfter(qh, input.now) ?? undefined) : undefined;
  const { commitment, delivery } = await recordQuietWatchObligationInTx(tx, rule, input, quietDeferred, quietEndsAt);
  return { settled: true, quietDeferred, quietEndsAt, rule: clone(rule), commitment, delivery };
}

export async function settleQuietHoursMatchedWatchRulesInTx(
  tx: Tx,
  input: {
    rules: readonly Pick<AssistantWatchRule, "id">[]; now: number; topicId?: string; conversationId?: number;
    situationId?: string; situationKey?: string; sourceApp?: string; sourceLabel?: string;
    title: string; summary: string; eventIds?: readonly string[]; quietHours?: AssistantQuietHours;
  },
): Promise<Array<{ rule: AssistantWatchRule; commitment: WorkCommitmentRecord; delivery: ProactiveDeliveryRecord }>> {
  const asstDoc = await tx.doc(AssistantDoc); ensureAssistantState(asstDoc);
  const qh = input.quietHours ?? asstDoc.quietHours, quietEndsAt = computeQuietHoursEndAfter(qh, input.now) ?? undefined;
  const out: Array<{ rule: AssistantWatchRule; commitment: WorkCommitmentRecord; delivery: ProactiveDeliveryRecord }> = [];
  for (const cand of input.rules) {
    const live = asstDoc.watchRules?.find((r) => r.id === cand.id);
    if (!live || live.status !== "active" || live.plan?.cancelledAt || live.plan?.pauseReason) continue;
    if (live.mode === "once" || live.expiresAt !== undefined) {
      const res = await settleFiniteWatchHitInTx(tx, {
        ruleId: live.id, now: input.now, topicId: input.topicId, conversationId: input.conversationId,
        situationId: input.situationId, situationKey: input.situationKey, sourceApp: input.sourceApp,
        sourceLabel: input.sourceLabel, title: input.title, summary: input.summary,
        sourceEventIds: input.eventIds, quietHours: qh,
      });
      if (res.settled) out.push({ rule: res.rule, commitment: res.commitment, delivery: res.delivery });
    } else {
      recordWatchRulesTriggeredInDoc(asstDoc, [live.id], input.now, input.situationId);
      const { commitment, delivery } = await recordQuietWatchObligationInTx(tx, live, {
        ruleId: live.id, now: input.now, wakeId: `watch-quiet:${live.id}:${input.situationId ?? input.now}`,
        topicId: input.topicId, conversationId: input.conversationId, situationId: input.situationId,
        situationKey: input.situationKey, sourceApp: input.sourceApp, sourceLabel: input.sourceLabel,
        title: input.title, summary: input.summary, sourceEventIds: input.eventIds, quietHours: qh,
      }, true, quietEndsAt);
      out.push({ rule: clone(live), commitment, delivery });
    }
  }
  return out;
}

async function resolveProactivePreferencesTextInTx(
  tx: Tx, opts?: { explicitText?: string; ledgerDbPath?: string; projectId?: string | null },
): Promise<{ text: string; revision: number }> {
  const [continuity, settings, personal] = await Promise.all([tx.doc(WorkContinuityDoc), tx.doc(KuloSettingsDoc), tx.doc(PersonalityDoc)]);
  ensureWorkContinuityState(continuity);
  let raw = opts?.explicitText;
  if (raw === undefined) {
    const defDir = opts?.ledgerDbPath ? path.join(path.dirname(opts.ledgerDbPath), "identity") : "";
    const dir = settings?.identity ? resolveEffectiveIdentityDir(settings, defDir) : defDir;
    const diskDoc = dir ? readIdentityContext(dir).find((d) => d.file === PROACTIVE_PREFERENCES_FILE) : undefined;
    const candidate = diskDoc?.text ?? (dir ? getLatestProactivePreferencesDirectorySnapshot(dir)?.content : undefined) ?? continuity.proactivePreferencesSnapshot ?? "";
    raw = isUneditedIdentityPlaceholder(PROACTIVE_PREFERENCES_FILE, candidate) ? "" : candidate;
  }
  const filtered = raw ? relationshipForModel(raw, forgottenForScope(personal, opts?.projectId)).trim() : "";
  return { text: filtered, revision: continuity.proactivePreferencesRevision ?? 0 };
}

export const bumpProactivePreferencesRevisionInTx = async (tx: Tx, snapshotText?: string): Promise<number> =>
  bumpProactivePreferencesRevisionInDoc(await tx.doc(WorkContinuityDoc), snapshotText);

export async function mutateProactivePreferencesWithRevision(
  harness: Harness, identityFiles: KuloIdentityFiles,
  input: { action?: "write" | "rollback"; expected: IdentityVersion; content?: string; backupId?: string; summary: string; commandId?: string },
  ctx: Context = BG,
): Promise<IdentitySaved & { proactivePreferencesRevision: number }> {
  if (input.commandId) {
    const existingRev = (await harness.snapshot(WorkContinuityDoc, ctx))?.proactivePreferencesCommands?.[input.commandId];
    if (existingRev !== undefined) {
      const cur = await identityFiles.read(PROACTIVE_PREFERENCES_FILE);
      return {
        file: PROACTIVE_PREFERENCES_FILE, version: cur.version, backupId: cur.lastBackup?.backupId ?? null,
        unchanged: true, proactivePreferencesRevision: existingRev,
        metadata: { operation: input.action === "rollback" ? "rollback" : "save", summary: input.summary, savedAt: new Date().toISOString(), restoredMissing: !cur.exists },
      };
    }
  }
  const saved = input.action === "rollback"
    ? await identityFiles.rollbackProactivePreferences({ expected: input.expected, backupId: input.backupId, summary: input.summary })
    : await identityFiles.saveProactivePreferences({ expected: input.expected, content: input.content, summary: input.summary });
  const latestRead = !saved.unchanged ? await identityFiles.read(PROACTIVE_PREFERENCES_FILE).catch(() => undefined) : undefined;
  const proactivePreferencesRevision = await harness.commit(async (tx) => {
    const doc = await tx.doc(WorkContinuityDoc); ensureWorkContinuityState(doc);
    const rev = saved.unchanged ? (doc.proactivePreferencesRevision ?? 0) : bumpProactivePreferencesRevisionInDoc(doc, latestRead?.content ?? input.content ?? "");
    if (input.commandId) { doc.proactivePreferencesCommands ??= {}; doc.proactivePreferencesCommands[input.commandId] = rev; }
    return rev;
  }, ctx);
  return { ...saved, proactivePreferencesRevision };
}

export async function evaluateAssistantProactiveAdmission(
  harness: Harness,
  input: ProactivePreferenceCandidate & { ledgerDbPath?: string; getPreferencesText?: () => string | undefined | Promise<string | undefined> },
  ctx: Context = BG,
): Promise<{ evaluation: ProactivePreferenceEvaluation; revision: number }> {
  const explicitText = input.getPreferencesText ? await input.getPreferencesText() : undefined;
  const { text, revision } = await harness.commit(async (tx) => {
    const st = await tx.doc(KuloStateDoc), topic = input.topicId ? st.topics?.[input.topicId] : undefined;
    return resolveProactivePreferencesTextInTx(tx, { explicitText, ledgerDbPath: input.ledgerDbPath, projectId: topic?.projectId });
  }, ctx);
  return { evaluation: evaluateProactivePreferencesText(text, input), revision };
}

export async function drainDeferredQuietHoursObligationsInTx(
  tx: Tx, input: { now: number; quietHours?: AssistantQuietHours; topicId?: string; proactivePreferencesText?: string; ledgerDbPath?: string },
): Promise<{ stillQuiet: boolean; drained: Array<{ commitment: WorkCommitmentRecord; delivery?: ProactiveDeliveryRecord }>; cancelledIds: string[] }> {
  const [doc, asstDoc, stateDoc, deliveryDoc] = await Promise.all([
    tx.doc(WorkContinuityDoc), tx.doc(AssistantDoc), tx.doc(KuloStateDoc), tx.doc(ProactiveDeliveryDoc),
  ]);
  ensureWorkContinuityState(doc); ensureAssistantState(asstDoc); ensureProactiveDeliveryState(deliveryDoc);
  const qh = input.quietHours ?? asstDoc.quietHours;
  if (qh?.allowWatchRules !== true && isWithinQuietHours(qh, input.now)) return { stillQuiet: true, drained: [], cancelledIds: [] };

  const drained: Array<{ commitment: WorkCommitmentRecord; delivery?: ProactiveDeliveryRecord }> = [], cancelledIds: string[] = [];
  let dirty = false, deferredByPrefs = false;
  for (const c of Object.values(doc.commitments)) {
    if (c.status !== "deferred" || c.actor !== "kulo" || (input.topicId && c.topicId !== input.topicId)) continue;
    const linked = c.deliveryRecordKey ? deliveryDoc.records[c.deliveryRecordKey] : undefined, topic = stateDoc.topics?.[c.topicId];
    if (linked?.outcomeReason !== "quiet_hours_deferred" && c.dueAt !== undefined && c.dueAt > input.now) continue;
    const { text: prefsText } = await resolveProactivePreferencesTextInTx(tx, {
      explicitText: input.proactivePreferencesText, ledgerDbPath: input.ledgerDbPath, projectId: c.projectId ?? topic?.projectId,
    });
    const track = linked?.track ?? (c.evidenceRefs.some((r) => r.startsWith("watch:")) ? "requested" : "unrequested");
    const prefEval = evaluateProactivePreferencesText(prefsText, {
      track, isCritical: linked?.isCritical, topicId: c.topicId, topicTitle: topic?.title,
      sourceApp: linked?.sourceApp, title: linked?.title, summary: c.summary, nowMs: input.now, timezone: qh?.timezone,
    });
    if (!prefEval.allowed && prefEval.action === "defer_quiet_hours" && !(track === "requested" && qh?.allowWatchRules === true)) {
      deferredByPrefs = true; continue;
    }
    const srcOff = Boolean(linked && !isAssistantAppActive(asstDoc, linked.sourceApp));
    const goalCancelled = Boolean(c.goalId && doc.goals[c.goalId]?.status === "cancelled");
    const prefSuppressed = !prefEval.allowed && prefEval.action !== "defer_quiet_hours";
    const revoked = Boolean(
      prefSuppressed || goalCancelled
      || (topic && (topic.deletedAt !== undefined || topic.archivedFromRoot || topic.archived || Number(topic.conversationId) !== c.conversationId))
      || linked?.reviewOutcome === "cancelled" || srcOff
      || linked?.ruleIds.some((rid) => {
        const r = asstDoc.watchRules?.find((x) => x.id === rid);
        if (!r || r.plan?.cancelledAt || r.plan?.pauseReason) return true;
        if (linked.ruleVersions?.[rid] && computeWatchRuleVersion(r) !== linked.ruleVersions[rid]) return true;
        if (r.status === "triggered" && (r.lastTriggeredAt ?? linked.createdAt) <= (r.expiresAt ?? Infinity)) return false;
        return r.status !== "active" || (r.expiresAt !== undefined && r.expiresAt <= input.now);
      })
      || (linked?.authEpoch && linked.authEpoch !== computeProactiveAuthEpoch(asstDoc, stateDoc, c.topicId, linked.sourceApp)),
    );
    if (revoked) {
      Object.assign(c, { status: "cancelled" as const, updatedAt: input.now });
      if (linked && linked.reviewOutcome !== "cancelled") {
        await settleProactiveDeliveryInTx(tx, linked.key, {
          reviewOutcome: "cancelled", disposition: "record", deliveryStatus: "none",
          outcomeReason: prefSuppressed ? (prefEval.reason ?? "proactive_preferences_suppressed") : "deferred_obligation_revoked", now: input.now,
        });
      }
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
  return { stillQuiet: deferredByPrefs && !drained.length && !cancelledIds.length, drained, cancelledIds };
}

export const scheduleCheckBackInTx = async (tx: Tx, input: ScheduleCheckBackInput): Promise<CheckBackRecord> =>
  scheduleCheckBackInDoc(await tx.doc(WorkContinuityDoc), input);

export const rescheduleCheckBackInTx = async (tx: Tx, input: { id: string; dueAt: number; now?: number }): Promise<CheckBackRecord> =>
  rescheduleCheckBackInDoc(await tx.doc(WorkContinuityDoc), input);

export const controlCheckBackInTx = async (
  tx: Tx, input: { id: string; action: Extract<OngoingTaskAction, "pause" | "resume" | "cancel" | "archive" | "restore" | "reschedule">; at?: number; pauseReason?: string; now?: number },
): Promise<CheckBackRecord> => controlCheckBackInDoc(await tx.doc(WorkContinuityDoc), input);

export async function claimCheckBackInTx(
  tx: Tx, input: { id: string; expectedGeneration: number; claimant: CheckBackClaimant; now: number },
): Promise<ClaimCheckBackResult> {
  const [doc, stateDoc] = await Promise.all([tx.doc(WorkContinuityDoc), tx.doc(KuloStateDoc)]);
  ensureWorkContinuityState(doc);
  const cb = doc.checkBacks[input.id];
  if (!cb) return { claimed: false, reason: "not_found" };
  const topic = stateDoc.topics?.[cb.topicId], parentGoal = doc.goals[cb.goalId];
  const topicInvalid = Boolean(topic && (topic.deletedAt !== undefined || topic.archivedFromRoot || topic.archived || Number(topic.conversationId) !== cb.conversationId));
  if (parentGoal?.status === "cancelled" || topicInvalid) {
    if (cb.status === "pending" || cb.status === "paused") {
      cb.status = "cancelled"; delete cb.pendingExecution; advanceCheckBackGenerationInDoc(doc, cb); cb.revision++; cb.updatedAt = input.now; doc.revision++;
    }
    return { claimed: false, reason: "cancelled", record: clone(cb) };
  }
  if (parentGoal && ((cb.goalGeneration !== undefined && cb.goalGeneration !== parentGoal.generation) || (cb.goalAuthEpoch !== undefined && cb.goalAuthEpoch !== parentGoal.authEpoch))) {
    if (cb.status === "pending" || cb.status === "paused" || cb.status === "claimed") {
      cb.status = "cancelled"; cb.lastOutcome = "stale_goal_generation"; delete cb.pendingExecution;
      advanceCheckBackGenerationInDoc(doc, cb); cb.revision++; cb.updatedAt = input.now; doc.revision++;
    }
    return { claimed: false, reason: "stale_generation", record: clone(cb) };
  }
  if (cb.status === "pending" && input.claimant === "timer" && cb.dueAt > input.now) return { claimed: false, reason: "not_yet_due", record: clone(cb) };
  if (cb.status === "pending" && cb.generation === input.expectedGeneration) {
    const claimedGeneration = advanceCheckBackGenerationInDoc(doc, cb);
    Object.assign(cb, {
      status: "claimed" as const, claimedBy: input.claimant, claimedAt: input.now,
      pendingExecution: { claimedGeneration, claimant: input.claimant, claimedAt: input.now }, updatedAt: input.now,
    });
    cb.revision++; doc.revision++;
    return { claimed: true, record: clone(cb) };
  }
  if (cb.status === "claimed") return { claimed: false, reason: "already_claimed", record: clone(cb) };
  if (cb.status === "cancelled") {
    return { claimed: false, reason: cb.lastOutcome === "stale_goal_generation" && cb.generation !== input.expectedGeneration ? "stale_generation" : "cancelled", record: clone(cb) };
  }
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
  const cb = doc.checkBacks[input.id], parentGoal = cb ? doc.goals[cb.goalId] : undefined;
  if (!cb || cb.status !== "claimed" || cb.generation !== input.expectedGeneration) return null;
  if (parentGoal && cb.goalGeneration !== undefined && cb.goalGeneration !== parentGoal.generation) return null;
  delete cb.pendingExecution;
  Object.assign(cb, { status: "completed" as const, lastOutcome: input.outcome?.trim() || "已完成单次复查", updatedAt: input.now ?? Date.now() });
  cb.revision++; doc.revision++;
  return clone(cb);
}

export async function recoverCheckBacksInTx(
  tx: Tx, now: number,
): Promise<{ due: CheckBackRecord[]; upcoming: CheckBackRecord[]; interruptedClaimed: CheckBackRecord[] }> {
  const [doc, stateDoc] = await Promise.all([tx.doc(WorkContinuityDoc), tx.doc(KuloStateDoc)]);
  ensureWorkContinuityState(doc);
  const hasTopics = Boolean(stateDoc.topics && Object.keys(stateDoc.topics).length > 0);
  const due: CheckBackRecord[] = [], upcoming: CheckBackRecord[] = [], interruptedClaimed: CheckBackRecord[] = [];
  for (const cb of Object.values(doc.checkBacks)) {
    const isCrashClaimed = cb.status === "claimed" && cb.pendingExecution !== undefined;
    if (cb.status !== "pending" && !isCrashClaimed) continue;
    const tp = stateDoc.topics?.[cb.topicId], g = doc.goals[cb.goalId];
    if (hasTopics && (!tp || tp.deletedAt !== undefined || tp.archived || tp.archivedFromRoot || Number(tp.conversationId) !== cb.conversationId)) continue;
    if (g && (g.status === "cancelled" || (cb.goalGeneration !== undefined && cb.goalGeneration !== g.generation) || (cb.goalAuthEpoch !== undefined && cb.goalAuthEpoch !== g.authEpoch))) continue;
    if (isCrashClaimed) interruptedClaimed.push(clone(cb));
    else (cb.dueAt <= now ? due : upcoming).push(clone(cb));
  }
  due.sort((a, b) => a.dueAt - b.dueAt); upcoming.sort((a, b) => a.dueAt - b.dueAt);
  interruptedClaimed.sort((a, b) => (a.pendingExecution?.claimedAt ?? a.dueAt) - (b.pendingExecution?.claimedAt ?? b.dueAt));
  return { due, upcoming, interruptedClaimed };
}
export const collectDueCheckBacksInTx = async (tx: Tx, now: number): Promise<CheckBackRecord[]> => (await recoverCheckBacksInTx(tx, now)).due;

const findAgendaTopicGrant = (h: Readonly<WorkHandoffDurableState>, tid: string): WorkAuthorityGrant | undefined =>
  h.grants[`topic:${tid}`] ?? (h.grants[tid]?.kind === "topic" ? h.grants[tid] : undefined);

export async function queryAuthorizedAgendaInTx(
  tx: Tx, callerOrInput: ScheduleCaller | ({ caller: ScheduleCaller } & QueryAuthorizedAgendaOptions), opts?: QueryAuthorizedAgendaOptions,
): Promise<AuthorizedAgendaView> {
  const caller = "caller" in callerOrInput ? callerOrInput.caller : callerOrInput;
  const options: QueryAuthorizedAgendaOptions = "caller" in callerOrInput ? callerOrInput : (opts ?? {});
  const includeDone = options.includeCompleted === true;
  const [continuity, stateDoc, asstDoc, checkinsDoc, handoffDoc, personal] = await Promise.all([
    tx.doc(WorkContinuityDoc), tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(KuloMainCheckinsDoc), tx.doc(WorkHandoffDoc), tx.doc(PersonalityDoc),
  ]);
  ensureWorkContinuityState(continuity); ensureWorkHandoffState(handoffDoc);
  const resolveValidTopic = (tid: string | undefined, cid?: number): string | null => {
    const mapped = cid !== undefined && cid > 0 ? stateDoc.conversationToTopic?.[String(cid)] : undefined, explicit = tid?.trim();
    return explicit && mapped && explicit !== mapped ? null : (mapped || explicit || "root");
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
    if (!resolved || !grant?.authEpoch || caller.isWorker || !caller.topicId || (caller.isAutomaticTurn && resolved !== caller.topicId)) return null;
    const tp = resolved !== "root" ? stateDoc.topics?.[resolved] : stateDoc.topics?.root;
    if (resolved !== "root" && (!tp || tp.deletedAt !== undefined || tp.archived || tp.archivedFromRoot)) return null;
    const auth = evaluateCrossAgentWorkAuthority(stateDoc, asstDoc, caller as CrossAgentWorkCaller, {
      targetKey: grant.targetKey, kind, topicId: resolved, projectId,
    }, grant);
    return auth.grantValid && (auth.role === "owner" || auth.role === "supervisor") && auth.exists && auth.summary ? grant : null;
  };
  const goalGrantFor = (g: Readonly<GoalRecord>): WorkAuthorityGrant | null => {
    const cand = handoffDoc.grants[`goal:${g.id}`] ?? handoffDoc.grants[g.id] ?? findAgendaTopicGrant(handoffDoc, g.topicId);
    if (!cand || (cand.kind === "goal" && g.generation > cand.generation)) return null;
    return checkGrant(g.topicId, g.conversationId, cand.kind, g.projectId, cand);
  };
  const ticketGrantFor = (t: Readonly<TicketRecord>): WorkAuthorityGrant | null => {
    const resolved = resolveRecordTopicId(stateDoc, t.originTopicId, t.originConversationId);
    const cand = handoffDoc.grants[`ticket:${t.id}`] ?? handoffDoc.grants[t.id] ?? findAgendaTopicGrant(handoffDoc, resolved);
    return checkGrant(t.originTopicId, t.originConversationId, cand?.kind ?? "ticket", t.projectId ?? t.originProjectId, cand);
  };
  const matchProj = (pid?: string | null) => options.projectId === undefined || (pid ?? null) === options.projectId;
  const safeCrossText = (raw: string, max: number, pid?: string | null) => {
    const clean = redactSummary(raw, max);
    return findMatchingForgottenTerm(clean, forgottenForScope(personal, pid)) ? "" : clean;
  };
  const goals: GoalRecord[] = [];
  for (const g of Object.values(continuity.goals)) {
    if ((!includeDone && (g.status === "completed" || g.status === "cancelled")) || !matchProj(g.projectId)) continue;
    const direct = canRead(g.topicId, g.conversationId), grant = direct ? null : goalGrantFor(g);
    if (!direct && !grant) continue;
    const projected = !direct && grant ? projectCrossAgentGoalSummary(g, grant, (s, m) => safeCrossText(s, m, g.projectId)) : clone(g);
    if (projected) goals.push(projected);
  }
  const commitments = Object.values(continuity.commitments).filter((c) =>
    (includeDone || isCommitmentOwed(c)) && matchProj(c.projectId)
    && (canRead(c.topicId, c.conversationId) || Boolean(c.goalId && continuity.goals[c.goalId] && goalGrantFor(continuity.goals[c.goalId]!))),
  ).flatMap((c) => {
    if (canRead(c.topicId, c.conversationId)) return [clone(c)];
    const sum = safeCrossText(c.summary, 240, c.projectId);
    return sum ? [{ ...clone(c), summary: sum, evidenceRefs: [] }] : [];
  });
  const checkBacks = Object.values(continuity.checkBacks).filter((cb) =>
    (includeDone || (cb.status !== "completed" && cb.status !== "cancelled"))
    && (canRead(cb.topicId, cb.conversationId) || Boolean(continuity.goals[cb.goalId] && goalGrantFor(continuity.goals[cb.goalId]!))),
  ).flatMap((cb) => {
    if (canRead(cb.topicId, cb.conversationId)) return [clone(cb)];
    const title = safeCrossText(cb.title, 200, continuity.goals[cb.goalId]?.projectId);
    return title ? [{ ...clone(cb), title }] : [];
  });
  const checkins = Object.values(checkinsDoc.checkins ?? {}).filter((c) => (includeDone || (!c.plan?.cancelledAt && !c.work?.completed)) && canRead(c.topicId, c.boundConversationId)).map((c) => (c.domain === "health" ? { ...clone(c), title: "健康检查" } : clone(c)));
  const watchRules = (asstDoc.watchRules ?? []).filter((w) => (includeDone || (!w.plan?.cancelledAt && (w.status === "active" || w.status === "paused"))) && canRead(w.targetTopicId || "root")).map((w) => (watchSources(w).includes("apple-health") ? { ...clone(w), label: "健康关注" } : clone(w)));
  const tickets: TicketRecord[] = [], ticketGrantOwners = new Map<string, string>();
  for (const t of Object.values(stateDoc.tickets ?? {})) {
    if ((!includeDone && !isTicketUnfinished(t) && !Boolean(t.schedule && !t.schedule.deletedAt && !t.schedule.plan?.cancelledAt)) || !matchProj(t.projectId ?? t.originProjectId)) continue;
    const direct = canRead(t.originTopicId, t.originConversationId), grant = direct ? null : ticketGrantFor(t);
    if (!direct && !grant) continue;
    if (!direct && grant) {
      const pid = t.projectId ?? t.originProjectId, projected = projectCrossAgentTicketSummary(t, (s, m) => safeCrossText(s, m, pid));
      if (!projected) continue;
      ticketGrantOwners.set(t.id, grant.ownerId); tickets.push(projected);
    } else tickets.push(clone(t));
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
