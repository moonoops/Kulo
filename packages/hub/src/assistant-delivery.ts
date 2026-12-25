import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Harness, Tx } from "@earendil-works/pi-durable";
import {
  isAssistantDecisionItem, type AssistantItemKind, type AssistantItemView,
  type AssistantMatterIdentity, type AssistantQuietHours, type AssistantWatchRule, type MainSessionNotificationEvent,
} from "@kulo/protocol";
import type { AssistantDispatch, SorterRecipient, StoredAssistantDigest, StoredAssistantEvent } from "./assistant-ledger.js";
import { computeWatchRuleVersion, doesOutgoingMatchMatter, doesWatchRuleStructurallyMatchEvents } from "./assistant-matter.js";
import {
  AssistantDoc, NEUTRAL_HEALTH_NOTIFICATION_SUMMARY_ZH, ensureAssistantState, isAssistantAppActive,
  recordWatchRulesTriggeredInDoc, type AssistantDurableState, type AssistantSituationRecord,
} from "./assistant-state.js";
import {
  BACKSTAGE_REVIEW_LEASE_TTL_MS, claimProactiveNotificationSend, commitProactiveWakeFailureOrCompensation, committedHealthRules,
  confirmProactiveCompensationNotified, hasActiveInFlightBackstageReview, hasAuthorizedQuietExemptRecordedRule,
  hasAuthorizedWakeWatchRule, hasPersistedBackstageReviewDecision, hasPersistedDeferredBackstageDraft, healthWakeId,
  inspectActiveBackstageReviewWakeSchedule, inspectProactiveSendLeaseWakeSchedule, inspectRetryWakeScheduleMap,
  isLiveWatchRuleQuietExemptAuthorized, isSingleRecordedRuleStillAuthorized, mergeRecordedWatchRulesForAfterCheckInTx,
  mergeWakeSchedules, normalizeSourceEventsStatus, readCommittedHealthWatchRuleIds, RECOVERY_RETRY_BACKOFF_MS,
  releaseProactiveNotificationSendLease, ruleVersion, settleEventReceipts, type BackstageReviewTasksSnapshot,
  type ProactiveNotificationIdentity, type ProactiveSourceEventsVerification, type VerifyProactiveSourceEventsFn, type WakeWatchRuleAuthCheckOptions,
} from "./assistant-send-lease.js";
import { BackstageBudgetDoc } from "./backstage-review.js";
import { KuloHttpError } from "./core/errors.js";
import { compact } from "./core/validation.js";
import { assertDeliveryIntent, DeliveryReceiptDoc, type DeliveryAck, type DeliveryIntent, type DeliveryReceipt } from "./delivery-receipts.js";
import { evaluateProactivePreferencesText } from "./identity-files.js";
import { planProblem, reasonText, revisePlan, type PlanAuthority } from "./ongoing-plan.js";
import {
  admitProactiveDeliveryInTx, allocateProactiveGenerationInTx, confirmProactiveNotificationInTx, inspectWakeTurnOutcome,
  listRecoverableProactiveDeliveries, ProactiveDeliveryDoc, resolveDeliveryObligationId, settleProactiveDeliveryInTx, type ProactiveDeliveryRecord,
} from "./proactive-delivery.js";
import { KuloStateDoc } from "./state.js";
import { computeQuietHoursEndAfter, createQuietResumeScheduler, evaluateEffectiveQuietWindow, type QuietResumeScheduler } from "./quiet-window.js";
import {
  deferProactiveDeliveryForQuietWindowInTx, drainDeferredQuietHoursObligationsInTx, ensureWorkContinuityState,
  hasDeferredQuietObligations, inspectDeferredQuietWakeScheduleInTx, recordWorkCommitmentInTx,
  settleFiniteWatchHitInTx, settleQuietHoursMatchedWatchRulesInTx, WorkContinuityDoc,
} from "./work-continuity.js";
import { resolveProactivePreferencesTextInTx } from "./work-handoff.js";

export {
  BACKSTAGE_REVIEW_LEASE_TTL_MS, claimProactiveNotificationSend, commitProactiveWakeFailureOrCompensation, committedHealthRules,
  confirmProactiveCompensationNotified, hasActiveInFlightBackstageReview, hasAuthorizedQuietExemptRecordedRule, hasAuthorizedWakeWatchRule,
  hasPersistedBackstageReviewDecision, hasPersistedDeferredBackstageDraft, healthWakeId, inspectActiveBackstageReviewWakeSchedule,
  inspectProactiveSendLeaseWakeSchedule, inspectRetryWakeScheduleMap, isLiveWatchRuleQuietExemptAuthorized, mergeRecordedWatchRulesForAfterCheckInTx,
  mergeWakeSchedules, readCommittedHealthWatchRuleIds, RECOVERY_RETRY_BACKOFF_MS, releaseProactiveNotificationSendLease, ruleVersion, settleEventReceipts,
  type BackstageReviewTasksSnapshot, type ProactiveNotificationIdentity, type ProactiveSourceEventsVerification, type VerifyProactiveSourceEventsFn, type WakeWatchRuleAuthCheckOptions,
};

export const sameDispatchRule = (r: AssistantWatchRule, decision?: AssistantDispatch) =>
  decision?.ruleVersions?.[r.id] === (decision?.candidateRules ? ruleVersion(r) : computeWatchRuleVersion(r, r.plan?.revision));

export function dispatchRecipients(decision: AssistantDispatch, current: readonly AssistantWatchRule[]): SorterRecipient[] {
  const targets = new Map<string, string[]>();
  // The snapshot is the requested destination. Never substitute a changed target.
  const candidates = decision.candidateRules ?? current;
  for (const id of new Set(decision.matchedRuleIds ?? [])) {
    const topicId = candidates.find((r) => r.id === id)?.targetTopicId ?? "root";
    const group = targets.get(topicId);
    if (group) group.push(id);
    else targets.set(topicId, [id]);
  }
  if (!targets.size) targets.set("root", []);
  return [...targets].map(([topicId, ruleIds]) => ({ topicId, ruleIds, outcome: "suppressed" }));
}

export function eventReceiptKeys(events: readonly StoredAssistantEvent[], topicId: string, legacyRuleIds?: readonly string[]) {
  // v4 interrupted dispatches used a rule key. Keep their identity on recovery.
  const ids = legacyRuleIds ? legacyRuleIds.length ? legacyRuleIds : [""] : [`topic:${topicId}`];
  return [...new Set(events.flatMap((e) => ids.map((id) =>
    createHash("sha256").update(JSON.stringify(["assistant-event", e.driverId, e.appId, e.nativeEventId, e.eventVersion, id])).digest("hex"))))];
}

// Commit alongside a synchronous visible card. A crash before the ledger is settled
// can replay classification but cannot publish a second result.
export async function claimEvents(tx: Tx, keys: readonly string[] | undefined, at: number, ruleIds: readonly string[] = []) {
  if (!keys?.length) return true;
  let fresh = false;
  for (const key of keys) {
    const receipt = await tx.doc(DeliveryReceiptDoc, key, { action: "assistant.event", fingerprint: key });
    if (receipt.phase !== "empty") continue;
    receipt.phase = "complete";
    receipt.ack = { deliveredAt: at, ruleIds: [...ruleIds] };
    fresh = true;
  }
  return fresh;
}

// Reserve event receipts at wake admission without prematurely marking complete.
// Actual publication or intentional silence settles the receipt to complete.
export async function admitEventReceipts(
  tx: Tx,
  keys: readonly string[] | undefined,
  at: number,
  meta: { wakeId: string; target: string; generation: number; ruleIds: readonly string[] },
) {
  if (!keys?.length) return true;
  let admitted = false;
  for (const key of keys) {
    const receipt = await tx.doc(DeliveryReceiptDoc, key, { action: "assistant.event", fingerprint: key });
    if (receipt.phase === "complete") continue;
    if (receipt.phase === "admitted") {
      const ack = receipt.ack as { wakeId?: unknown; target?: unknown; generation?: unknown };
      if (ack.wakeId === meta.wakeId && ack.target === meta.target && ack.generation === meta.generation) {
        admitted = true;
      }
      continue;
    }
    receipt.phase = "admitted";
    receipt.ack = { admittedAt: at, wakeId: meta.wakeId, target: meta.target, generation: meta.generation, ruleIds: [...meta.ruleIds] };
    admitted = true;
  }
  return admitted;
}

// A semantic match recovered later may share a target with a mandatory alert.
// Consume those subscriptions once and merge surviving rule identities into the active obligation.
export async function addRecoveredMatches(
  tx: Tx, doc: AssistantDurableState, keys: readonly string[], rules: readonly AssistantWatchRule[], topicId: string,
  situationId: string, now: number, available?: PlanAuthority, eventIds?: readonly string[],
  eventContext?: { events?: readonly StoredAssistantEvent[]; sourceApp?: string },
) {
  if (!rules.length || !await admitRules(tx, doc, rules, topicId, now, available, false, eventContext)) return;
  const added = new Set<string>(), ackWakes = new Set<string>(), keySet = new Set(keys);
  for (const key of keys) {
    const receipt = await tx.doc(DeliveryReceiptDoc, key, { action: "assistant.event", fingerprint: key });
    if (receipt.phase !== "complete" && receipt.phase !== "admitted") continue;
    const ackWake = (receipt.ack as { wakeId?: unknown })?.wakeId;
    if (typeof ackWake === "string" && ackWake) ackWakes.add(ackWake);
    const seen = new Set(Array.isArray(receipt.ack.ruleIds) ? receipt.ack.ruleIds : []);
    for (const r of rules) if (!seen.has(r.id)) { seen.add(r.id); added.add(r.id); }
    receipt.ack.ruleIds = [...seen];
  }
  const [deliveryDoc, continuityDoc, stateDoc] = await Promise.all([
    tx.doc(ProactiveDeliveryDoc), tx.doc(WorkContinuityDoc), tx.doc(KuloStateDoc),
  ]);
  ensureWorkContinuityState(continuityDoc);
  const cleanEvIds = eventIds?.filter((id): id is string => typeof id === "string" && id.length > 0);
  const targetObl = cleanEvIds?.length ? resolveDeliveryObligationId({ target: topicId, wakeId: "", sourceEventIds: cleanEvIds }) : undefined;
  const newRuleIds = rules.map((r) => r.id);
  const newVersions = Object.fromEntries(rules.map((r) => [r.id, ruleVersion(r)]));
  const hasFinite = rules.some((r) => r.mode === "once" || r.expiresAt !== undefined);
  let commitDirty = false;
  for (const rec of Object.values(deliveryDoc.records ?? {})) {
    if (rec.target !== topicId || rec.reviewOutcome === "cancelled" || rec.supersededAt !== undefined) continue;
    const matchObl = Boolean(targetObl && resolveDeliveryObligationId(rec) === targetObl);
    const matchKeys = Boolean(rec.receiptKeys?.some((rk) => keySet.has(rk)));
    const matchWake = ackWakes.has(rec.wakeId);
    const matchSit = !cleanEvIds?.length && !rec.sourceEventIds?.length && rec.situationId === situationId;
    if (!matchObl && !matchKeys && !matchWake && !matchSit) continue;
    rec.ruleIds = [...new Set([...rec.ruleIds, ...newRuleIds])];
    rec.ruleVersions = { ...(rec.ruleVersions ?? {}), ...newVersions };
    rec.track = "requested";
    const linkedCommits = Object.values(continuityDoc.commitments).filter((c) => c.deliveryRecordKey === rec.key);
    for (const c of linkedCommits) {
      const nextRefs = [...new Set([...c.evidenceRefs, ...newRuleIds.map((id) => `watch:${id}`)])];
      if (nextRefs.length !== c.evidenceRefs.length) { c.evidenceRefs = nextRefs; commitDirty = true; }
    }
    if (!linkedCommits.length && hasFinite && rec.deliveryStatus !== "published") {
      await recordWorkCommitmentInTx(tx, {
        topicId, conversationId: rec.conversationId || stateDoc.topics?.[topicId]?.conversationId || 1,
        projectId: stateDoc.topics?.[topicId]?.projectId, actor: "kulo", summary: rec.summary || rec.title,
        epistemic: "confirmed", evidenceRefs: rec.ruleIds.map((id) => `watch:${id}`),
        recordedAt: rec.createdAt, status: rec.deliveryStatus === "deferred" ? "deferred" : "owed",
        deliveryRecordKey: rec.key, now,
      });
    }
  }
  if (commitDirty) continuityDoc.revision++;
  if (added.size) recordWatchRulesTriggeredInDoc(doc, [...added], now, situationId);
}

export async function admitRules(
  tx: Tx, doc: AssistantDurableState, expected: readonly AssistantWatchRule[], target: string, now: number,
  available?: PlanAuthority, after = false, eventContext?: { events?: readonly StoredAssistantEvent[]; sourceApp?: string },
) {
  const topic = (await tx.doc(KuloStateDoc)).topics?.[target];
  if (!topic || topic.deletedAt !== undefined || topic.archivedFromRoot) return false;
  if (!expected.length) return !topic.assistant || !available || await available(tx, topic);
  let validCount = 0;
  for (const rule of expected) {
    const cur = doc.watchRules?.find((r) => r.id === rule.id);
    if (!cur || (cur.targetTopicId ?? "root") !== target || ruleVersion(cur) !== ruleVersion(rule) || cur.plan?.cancelledAt || cur.plan?.pauseReason ||
      (cur.status !== "active" && !(after && cur.status === "triggered")) ||
      (cur.expiresAt !== undefined && cur.expiresAt <= now)) {
      if (!after) return false;
      continue;
    }
    if (eventContext && (eventContext.events?.length || eventContext.sourceApp)) {
      if (!doesWatchRuleStructurallyMatchEvents(cur, eventContext.events ?? [], eventContext.sourceApp)) {
        if (!after) return false;
        continue;
      }
    }
    const reason = await planProblem(tx, topic, cur.plan, [], doc, available);
    if (reason) {
      cur.status = "paused";
      revisePlan(cur).pauseReason = reasonText[reason];
      cur.updatedAt = now;
      doc.revision++;
      if (!after) return false;
      continue;
    }
    validCount += 1;
  }
  if (validCount === 0) return false;
  return !topic.assistant || !available || await available(tx, topic);
}

export interface PendingCardRuleDelivery {
  recKey: string;
  identity: ProactiveNotificationIdentity;
}

export type CardAlertDeliveryResult = "delivered" | "deferred" | "rejected";

export async function settleCardWatchRulesInTx(
  tx: Tx,
  doc: AssistantDurableState,
  p: {
    matchedRules: readonly AssistantWatchRule[];
    effectivePreIds: readonly string[];
    hasKeys: boolean;
    receiptKeys?: readonly string[];
    expectAlertNotification: boolean;
    isCritical: boolean;
    track?: "requested" | "unrequested";
    now: number;
    topicId: string;
    situationId: string;
    situationKey: string;
    sourceApp: string;
    sourceLabel: string;
    title: string;
    summary: string;
    eventIds?: readonly string[];
    proactivePreferencesText?: string;
    prefsReadFailed?: boolean;
    ledgerDbPath?: string;
  },
): Promise<{ quietDeferred: boolean; pendingDeliveries: PendingCardRuleDelivery[]; continuousRules: AssistantWatchRule[] }> {
  const [stateDoc, deliveryDoc, continuityDoc] = await Promise.all([
    tx.doc(KuloStateDoc), tx.doc(ProactiveDeliveryDoc), tx.doc(WorkContinuityDoc),
  ]);
  ensureWorkContinuityState(continuityDoc);
  const rawCands = p.matchedRules.length
    ? p.matchedRules
    : p.hasKeys
    ? p.effectivePreIds.map((id) => doc.watchRules?.find((r) => r.id === id)).filter((r): r is AssistantWatchRule => Boolean(r))
    : [];
  const liveRules = [...new Map(rawCands.map((c) => [c.id, doc.watchRules?.find((r) => r.id === c.id)])).values()]
    .filter((r): r is AssistantWatchRule => Boolean(
      r && r.status === "active" && !r.plan?.cancelledAt && !r.plan?.pauseReason && (r.expiresAt === undefined || p.now <= r.expiresAt),
    ));
  const topic = stateDoc.topics?.[p.topicId];
  let prefsText = "";
  let prefsFailed = Boolean(p.prefsReadFailed);
  if (!p.isCritical && !prefsFailed) {
    try {
      prefsText = (await resolveProactivePreferencesTextInTx(tx, {
        explicitText: p.proactivePreferencesText, ledgerDbPath: p.ledgerDbPath, projectId: topic?.projectId,
      })).text;
    } catch {
      prefsFailed = true;
    }
  }
  const effTrack = p.track ?? (liveRules.length > 0 ? "requested" : "unrequested");
  const hasQuietExemptRule = liveRules.some((r) =>
    isLiveWatchRuleQuietExemptAuthorized(doc.watchRules, {
      ruleId: r.id, topicId: p.topicId, now: p.now, recordedVersion: ruleVersion(r),
    }),
  );
  const effQuiet = p.isCritical
    ? { quiet: false, nextEffectiveWakeAt: null }
    : evaluateEffectiveQuietWindow({
        nowMs: p.now, quietHours: doc.quietHours, proactivePreferencesText: prefsText,
        isCritical: false, isWatchRule: hasQuietExemptRule, timezone: doc.quietHours?.timezone,
      });
  const prefEval = p.isCritical || prefsFailed
    ? { allowed: true, action: "allow" as const }
    : evaluateProactivePreferencesText(prefsText, {
        track: effTrack, isCritical: false, topicId: p.topicId, topicTitle: topic?.title,
        sourceApp: p.sourceApp, title: p.title, summary: p.summary, nowMs: p.now, timezone: doc.quietHours?.timezone,
      });
  const txQuiet = !p.isCritical && (prefsFailed || effQuiet.quiet || prefEval.action === "defer_quiet_hours");
  if (!liveRules.length) return { quietDeferred: txQuiet, pendingDeliveries: [], continuousRules: [] };

  const allRuleIds = liveRules.map((r) => r.id);
  const allRuleVersions = Object.fromEntries(liveRules.map((r) => [r.id, ruleVersion(r)]));
  const mergeAllIntoKeys = (recKeys: Iterable<string>) => {
    let dirty = false;
    for (const rk of recKeys) {
      const rec = deliveryDoc.records?.[rk];
      if (!rec) continue;
      rec.ruleIds = [...new Set([...rec.ruleIds, ...allRuleIds])];
      rec.ruleVersions = { ...(rec.ruleVersions ?? {}), ...allRuleVersions };
      if (p.receiptKeys?.length) rec.receiptKeys = [...new Set([...(rec.receiptKeys ?? []), ...p.receiptKeys])];
      for (const c of Object.values(continuityDoc.commitments)) {
        if (c.deliveryRecordKey !== rk) continue;
        const nextRefs = [...new Set([...c.evidenceRefs, ...allRuleIds.map((id) => `watch:${id}`)])];
        if (nextRefs.length !== c.evidenceRefs.length) { c.evidenceRefs = nextRefs; dirty = true; }
      }
    }
    if (dirty) continuityDoc.revision++;
  };

  const finiteRules = liveRules.filter((r) => r.mode === "once" || r.expiresAt !== undefined);
  const continuousRules = liveRules.filter((r) => r.mode !== "once" && r.expiresAt === undefined);
  const sharedWakeId = `watch-card:${liveRules[0]!.id}:${p.situationId}`;

  if (txQuiet) {
    const settledKeys = new Set<string>();
    for (const rule of finiteRules) {
      const res = await settleFiniteWatchHitInTx(tx, {
        ruleId: rule.id, now: p.now, wakeId: sharedWakeId, topicId: p.topicId,
        situationId: p.situationId, situationKey: p.situationKey, sourceApp: p.sourceApp,
        sourceLabel: p.sourceLabel, title: p.title, summary: p.summary, sourceEventIds: p.eventIds,
        isCritical: p.isCritical, quietHours: doc.quietHours, proactivePreferencesText: prefsText, ledgerDbPath: p.ledgerDbPath,
      });
      if (!res.settled) continue;
      settledKeys.add(res.delivery.key);
      if (!res.quietDeferred) {
        const fallbackWakeAt = prefsFailed ? (computeQuietHoursEndAfter(doc.quietHours, p.now) ?? (p.now + 60_000)) : effQuiet.nextEffectiveWakeAt;
        await deferProactiveDeliveryForQuietWindowInTx(tx, { recKey: res.delivery.key, now: p.now, quietEndsAt: fallbackWakeAt });
      }
    }
    if (continuousRules.length) {
      if (settledKeys.size > 0) {
        recordWatchRulesTriggeredInDoc(doc, continuousRules.map((r) => r.id), p.now, p.situationId);
      } else {
        const contSettled = await settleQuietHoursMatchedWatchRulesInTx(tx, {
          rules: [continuousRules[0]!], now: p.now, topicId: p.topicId, situationId: p.situationId, situationKey: p.situationKey,
          sourceApp: p.sourceApp, sourceLabel: p.sourceLabel, title: p.title, summary: p.summary, eventIds: p.eventIds,
          quietHours: doc.quietHours, proactivePreferencesText: prefsText, ledgerDbPath: p.ledgerDbPath,
        });
        if (continuousRules.length > 1) {
          recordWatchRulesTriggeredInDoc(doc, continuousRules.slice(1).map((r) => r.id), p.now, p.situationId);
        }
        for (const s of contSettled) settledKeys.add(s.delivery.key);
      }
    }
    mergeAllIntoKeys(settledKeys);
    return { quietDeferred: true, pendingDeliveries: [], continuousRules: [] };
  }

  let anyQuietDeferred = false;
  const settledKeys = new Set<string>();
  const pendingByKey = new Map<string, PendingCardRuleDelivery>();
  for (const rule of finiteRules) {
    const settled = await settleFiniteWatchHitInTx(tx, {
      ruleId: rule.id, now: p.now, wakeId: sharedWakeId,
      topicId: p.topicId, situationId: p.situationId, situationKey: p.situationKey,
      sourceApp: p.sourceApp, sourceLabel: p.sourceLabel, title: p.title, summary: p.summary,
      sourceEventIds: p.eventIds, isCritical: p.isCritical, quietHours: doc.quietHours,
      proactivePreferencesText: prefsText, ledgerDbPath: p.ledgerDbPath,
    });
    if (!settled.settled) continue;
    settledKeys.add(settled.delivery.key);
    if (settled.quietDeferred) {
      anyQuietDeferred = true;
      continue;
    }
    const liveRec = deliveryDoc.records?.[settled.delivery.key];
    if (!liveRec) continue;
    const obl = resolveDeliveryObligationId(liveRec);
    const notificationId = liveRec.notificationId ?? `asst-card:${obl}:${liveRec.generation}`;
    Object.assign(liveRec, {
      reviewOutcome: "prepared" as const, compensatedAt: p.now,
      notificationPending: true, notificationId, updatedAt: p.now,
    });
    if (p.expectAlertNotification) {
      pendingByKey.set(liveRec.key, { recKey: liveRec.key, identity: { obligationId: obl, generation: liveRec.generation, notificationId } });
    } else {
      await confirmProactiveNotificationInTx(tx, liveRec.key, p.now);
    }
  }
  if (continuousRules.length) {
    if (p.hasKeys || p.matchedRules.length) {
      recordWatchRulesTriggeredInDoc(doc, continuousRules.map((r) => r.id), p.now, p.situationId);
    }
    if (!settledKeys.size && p.expectAlertNotification) {
      const contWakeId = `watch-card-cont:${continuousRules[0]!.id}:${p.situationId}:${p.now}`;
      const generation = await allocateProactiveGenerationInTx(tx, contWakeId, p.topicId);
      const convId = topic?.conversationId ?? 1;
      const cleanEvIds = p.eventIds?.filter((id): id is string => typeof id === "string" && id.length > 0);
      const obl = resolveDeliveryObligationId({ target: p.topicId, wakeId: contWakeId, sourceEventIds: cleanEvIds });
      const notificationId = `asst-card:${obl}:${generation}`;
      const liveRec = await admitProactiveDeliveryInTx(tx, {
        wakeId: contWakeId, target: p.topicId, conversationId: convId, generation, obligationId: obl, track: "requested",
        situationId: p.situationId, situationKey: p.situationKey, sourceApp: p.sourceApp, sourceLabel: p.sourceLabel,
        title: p.title, summary: p.summary, isCritical: p.isCritical || undefined,
        ruleIds: allRuleIds, ruleVersions: allRuleVersions,
        sourceEventIds: cleanEvIds?.length ? cleanEvIds : undefined, receiptKeys: p.receiptKeys ? [...p.receiptKeys] : undefined,
        requestId: `kulo:watch-card:${contWakeId}:${generation}`,
        reviewOutcome: "prepared", disposition: "deliver", deliveryStatus: "owed",
        compensatedAt: p.now, notificationPending: true, notificationId, createdAt: p.now, updatedAt: p.now,
      });
      settledKeys.add(liveRec.key);
      const finalObl = resolveDeliveryObligationId(liveRec);
      const finalNotifId = liveRec.notificationId ?? notificationId;
      liveRec.notificationId = finalNotifId;
      liveRec.notificationPending = true;
      pendingByKey.set(liveRec.key, { recKey: liveRec.key, identity: { obligationId: finalObl, generation: liveRec.generation, notificationId: finalNotifId } });
    }
  }
  mergeAllIntoKeys(settledKeys);
  return { quietDeferred: anyQuietDeferred, pendingDeliveries: anyQuietDeferred ? [] : [...pendingByKey.values()], continuousRules };
}

export async function deliverOrDeferCardAlert(
  harness: Harness,
  p: {
    sitId: string; sitKey: string; kind: AssistantItemKind; topicId?: string; targetTopicId: string;
    sourceApp: string; sourceLabel: string; title: string; summary: string; eventIds?: readonly string[];
    isCritical: boolean; track: "requested" | "unrequested"; matchedRuleIds?: readonly string[];
    ruleVersions?: Readonly<Record<string, string>>; timezone?: string; ledgerDbPath: string;
    getPreferencesText?: () => string | undefined | Promise<string | undefined>;
    verifySourceEvents?: VerifyProactiveSourceEventsFn;
    pendingDeliveries: readonly PendingCardRuleDelivery[];
    continuousRules: readonly AssistantWatchRule[];
    syncQuietTimer: () => Promise<unknown>;
    onCardAlertNotification?: (i: { situationId: string; topicId?: string; title: string; summary: string; isCritical?: boolean; notificationId?: string }) => boolean | void;
    now: () => number;
  },
  ctx: Context = BACKGROUND_CONTEXT,
): Promise<CardAlertDeliveryResult> {
  if (p.kind === "alert" && p.pendingDeliveries.length) {
    if (!p.onCardAlertNotification) return "rejected";
    const allowed: Array<{ pd: PendingCardRuleDelivery; sendToken: string; confirmed?: boolean }> = [];
    let liveTitle = p.title, liveSummary = p.summary, anyDeferred = false, sent = false;
    try {
      for (const pd of p.pendingDeliveries) {
        const claimed = await claimProactiveNotificationSend(harness, {
          recKey: pd.recKey, expected: pd.identity, verifySourceEvents: p.verifySourceEvents,
          getPreferencesText: p.getPreferencesText, ledgerDbPath: p.ledgerDbPath, now: p.now,
        }, ctx);
        if (claimed.deferredToQuiet) anyDeferred = true;
        if (claimed.allowed && claimed.sendToken) {
          allowed.push({ pd, sendToken: claimed.sendToken });
          if (claimed.title) liveTitle = claimed.title;
          if (claimed.summary) liveSummary = claimed.summary;
        }
      }
      if (!allowed.length) {
        await p.syncQuietTimer();
        return anyDeferred ? "deferred" : "rejected";
      }
      sent = p.onCardAlertNotification(compact({
        situationId: p.sitId, topicId: p.topicId, title: liveTitle, summary: liveSummary,
        isCritical: p.isCritical, notificationId: allowed[0]!.pd.identity.notificationId,
      })) !== false;
      if (sent) {
        for (const item of allowed) {
          item.confirmed = await confirmProactiveCompensationNotified(harness, item.pd.recKey, p.now, ctx, item.pd.identity, item.sendToken);
        }
      }
    } finally {
      for (const item of allowed) {
        if (!item.confirmed) {
          await releaseProactiveNotificationSendLease(harness, item.pd.recKey, item.sendToken, ctx, p.now).catch(() => {});
        }
      }
    }
    return sent && allowed.every((x) => x.confirmed === true) ? "delivered" : "rejected";
  }

  if (p.verifySourceEvents && p.eventIds?.length) {
    const st = normalizeSourceEventsStatus(await p.verifySourceEvents(p.eventIds).catch(() => "unavailable" as const));
    if (st !== "alive") return "rejected";
  }
  let explicitPrefs: string | undefined;
  let prefsReadFailed = false;
  if (!p.isCritical && p.getPreferencesText) {
    try {
      explicitPrefs = await p.getPreferencesText();
    } catch {
      prefsReadFailed = true;
    }
  }
  const finalCheck = await harness.commit(async (tx) => {
    const [doc, st] = await Promise.all([tx.doc(AssistantDoc), tx.doc(KuloStateDoc)]);
    ensureAssistantState(doc);
    let prefsText = "";
    const topic = st.topics?.[p.targetTopicId];
    if (!p.isCritical && !prefsReadFailed) {
      try {
        prefsText = (await resolveProactivePreferencesTextInTx(tx, {
          explicitText: explicitPrefs, ledgerDbPath: p.ledgerDbPath, projectId: topic?.projectId,
        })).text;
      } catch {
        prefsReadFailed = true;
      }
    }
    const ts = p.now();
    if (!isAssistantAppActive(doc, p.sourceApp)
        || doc.situations?.[p.sitId]?.status !== "open"
        || !doc.items.some((i) => i.situationId === p.sitId)) {
      return "rejected" as const;
    }
    const expectedIds = p.matchedRuleIds ?? p.continuousRules.map((r) => r.id);
    let survivingCount = 0;
    let quietExemptCount = 0;
    if (expectedIds.length) {
      const synthRec = { ruleIds: [...expectedIds], ruleVersions: p.ruleVersions ? { ...p.ruleVersions } : undefined, createdAt: ts } as ProactiveDeliveryRecord;
      survivingCount = expectedIds.filter((id) => isSingleRecordedRuleStillAuthorized(doc, synthRec, id, p.targetTopicId, ts)).length;
      if (survivingCount === 0) return "rejected" as const;
      quietExemptCount = expectedIds.filter((id) =>
        isLiveWatchRuleQuietExemptAuthorized(doc.watchRules, {
          ruleId: id, topicId: p.targetTopicId, now: ts, recordedVersion: p.ruleVersions?.[id],
        }),
      ).length;
    }
    if (!p.isCritical) {
      if (!prefsReadFailed) {
        const prefEval = evaluateProactivePreferencesText(prefsText, {
          track: p.track, isCritical: false, topicId: p.targetTopicId, topicTitle: topic?.title,
          sourceApp: p.sourceApp, title: p.title, summary: p.summary, nowMs: ts, timezone: p.timezone ?? doc.quietHours?.timezone,
        });
        if (!prefEval.allowed && prefEval.action !== "defer_quiet_hours") return "rejected" as const;
        const effQuiet = evaluateEffectiveQuietWindow({
          nowMs: ts, quietHours: doc.quietHours, proactivePreferencesText: prefsText,
          isCritical: false, isWatchRule: quietExemptCount > 0, timezone: p.timezone ?? doc.quietHours?.timezone,
        });
        if (effQuiet.quiet || prefEval.action === "defer_quiet_hours") {
          if (p.continuousRules.length) {
            await settleQuietHoursMatchedWatchRulesInTx(tx, {
              rules: p.continuousRules, now: ts, topicId: p.targetTopicId, situationId: p.sitId, situationKey: p.sitKey,
              sourceApp: p.sourceApp, sourceLabel: p.sourceLabel, title: p.title, summary: p.summary,
              eventIds: p.eventIds, proactivePreferencesText: prefsText, ledgerDbPath: p.ledgerDbPath,
            });
            return "deferred_with_rules" as const;
          }
          return "deferred" as const;
        }
      } else {
        if (p.continuousRules.length) {
          await settleQuietHoursMatchedWatchRulesInTx(tx, {
            rules: p.continuousRules, now: ts, topicId: p.targetTopicId, situationId: p.sitId, situationKey: p.sitKey,
            sourceApp: p.sourceApp, sourceLabel: p.sourceLabel, title: p.title, summary: p.summary,
            eventIds: p.eventIds, proactivePreferencesText: "", ledgerDbPath: p.ledgerDbPath,
          });
          return "deferred_with_rules" as const;
        }
        return "deferred" as const;
      }
    }
    return "ready" as const;
  }, ctx);
  if (finalCheck === "rejected") return "rejected";
  if (finalCheck === "deferred_with_rules") {
    await p.syncQuietTimer();
    return "deferred";
  }
  if (finalCheck === "deferred") return "deferred";
  if (p.kind === "alert" && p.onCardAlertNotification) {
    const ok = p.onCardAlertNotification(compact({ situationId: p.sitId, topicId: p.topicId, title: p.title, summary: p.summary, isCritical: p.isCritical }));
    if (ok === false) return "rejected";
  }
  return "delivered";
}

export const unclassifiedEventKey = (ev: StoredAssistantEvent) =>
  `unclassified:${ev.appId}:${ev.messageMeta?.chatId || ev.threadHint || ev.id}`;

export function inspectItemDeliveryReceipt<T extends DeliveryAck>(r: Readonly<DeliveryReceipt> | undefined, intent: DeliveryIntent, rejectAdmitted: boolean): T | undefined {
  if (!r) return undefined;
  assertDeliveryIntent(r, intent);
  if (r.phase === "complete") return r.ack as unknown as T;
  if (rejectAdmitted && r.phase === "admitted") throw new KuloHttpError(409, "action_in_flight_or_unknown", "该动作正在执行或结果未决，请先核对目标应用。");
  return undefined;
}
export async function checkItemDeliveryReceiptInTx<T extends DeliveryAck>(tx: Tx, intent: DeliveryIntent | undefined, rejectAdmitted: boolean): Promise<T | undefined> {
  if (!intent) return undefined;
  return inspectItemDeliveryReceipt<T>(await tx.doc(DeliveryReceiptDoc, intent.key, { fingerprint: intent.fingerprint, action: intent.action }), intent, rejectAdmitted);
}

export function doesItemMatchOutgoingEvent(
  item: Pick<AssistantItemView, "kind" | "pendingAction" | "sourceApp" | "title" | "updatedAt" | "matterIdentity">,
  sit: AssistantSituationRecord | undefined,
  ev: StoredAssistantEvent,
): boolean {
  if (isAssistantDecisionItem(item)) return false;
  const openPromiseIds = Object.entries(sit?.anchorPromises ?? {})
    .filter(([k, p]) => k !== "__situation__" && (p.completedAt ?? 0) < p.promisedAt)
    .map(([k]) => k);
  const msgSet = sit?.incomingMessageIds?.length || openPromiseIds.length
    ? new Set([...(sit?.incomingMessageIds ?? []), ...openPromiseIds])
    : undefined;
  return doesOutgoingMatchMatter({
    sourceApp: item.sourceApp,
    situationKey: sit?.key,
    title: item.title || sit?.title,
    minOccurredAt: item.updatedAt - 60_000,
    matter: item.matterIdentity ?? sit?.matterIdentity,
    incomingMessageIds: msgSet,
  }, ev);
}

export interface EscalationMergeShape {
  digest: StoredAssistantDigest; events: StoredAssistantEvent[];
  matterIdentity?: AssistantMatterIdentity; outgoingPromiseEvent?: StoredAssistantEvent;
  matchedRuleIds?: string[]; deterministicRuleIds?: string[]; rulesOnly?: boolean;
  decision?: AssistantDispatch; dispatchIds?: string[]; recovered?: boolean;
}
const mergeIds = (a?: string[], b?: string[]) => (a?.length || b?.length ? [...new Set([...(a ?? []), ...(b ?? [])])] : undefined);
export const mergeEscalationPayload = <T extends EscalationMergeShape>(prev: T | undefined, next: T): T =>
  !prev ? next : compact({
    digest: next.digest, rulesOnly: prev.rulesOnly || next.rulesOnly,
    matterIdentity: next.matterIdentity ?? prev.matterIdentity,
    outgoingPromiseEvent: next.outgoingPromiseEvent ?? prev.outgoingPromiseEvent,
    dispatchIds: mergeIds(prev.dispatchIds, next.dispatchIds),
    decision: next.decision && { ...next.decision, ruleVersions: { ...prev.decision?.ruleVersions, ...next.decision.ruleVersions } },
    events: [...new Map([...prev.events, ...next.events].map((e) => [e.id, e])).values()].slice(-16),
    matchedRuleIds: mergeIds(prev.matchedRuleIds, next.matchedRuleIds),
    deterministicRuleIds: mergeIds(prev.deterministicRuleIds, next.deterministicRuleIds),
  }) as T;

export function createCoordinatorQuietTimer(
  host: {
    harness: Harness; ledger: { dbPath: string; verifySourceEvents: VerifyProactiveSourceEventsFn };
    getProactivePreferencesText?: () => string | undefined | Promise<string | undefined>;
    reconcileProactiveDeliveries?: (ctx: Context) => Promise<void>;
    onItemsChanged: (rev: number, items: AssistantItemView[]) => void;
    onCardAlertNotification?: (i: { situationId: string; topicId?: string; title: string; summary: string; isCritical?: boolean; notificationId?: string }) => boolean | void;
    setTimer?: (fn: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
    clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
  },
  now: () => number, isBlocked: () => boolean,
): QuietResumeScheduler {
  let cachedDeliv: { records?: Record<string, ProactiveDeliveryRecord> } | undefined;
  let cachedBudget: BackstageReviewTasksSnapshot | undefined;
  let cachedQh: AssistantQuietHours | undefined;
  let inWakeDue = 0;
  const sched = createQuietResumeScheduler({
    now, isBlocked, setTimer: host.setTimer, clearTimer: host.clearTimer,
    computeNextWakeAt: async (nowMs) => {
      const [asstSnap, contSnap, delivSnap, budgetSnap] = await Promise.all([
        host.harness.snapshot(AssistantDoc, BACKGROUND_CONTEXT),
        host.harness.snapshot(WorkContinuityDoc, BACKGROUND_CONTEXT),
        host.harness.snapshot(ProactiveDeliveryDoc, BACKGROUND_CONTEXT),
        host.harness.snapshot(BackstageBudgetDoc, BACKGROUND_CONTEXT),
      ]);
      cachedDeliv = delivSnap; cachedBudget = budgetSnap; cachedQh = asstSnap?.quietHours;
      const proactivePreferencesText = await host.getProactivePreferencesText?.();
      const leaseSched = mergeWakeSchedules(
        inspectProactiveSendLeaseWakeSchedule(delivSnap, nowMs, { quietHours: cachedQh, proactivePreferencesText }),
        inspectActiveBackstageReviewWakeSchedule(delivSnap, budgetSnap, nowMs),
      );
      if (!hasDeferredQuietObligations(contSnap, delivSnap)) return leaseSched;
      return host.harness.commit(async (tx) => {
        const [liveAsst, liveDeliv, liveBudget] = await Promise.all([tx.doc(AssistantDoc), tx.doc(ProactiveDeliveryDoc), tx.doc(BackstageBudgetDoc)]);
        const liveLease = mergeWakeSchedules(
          inspectProactiveSendLeaseWakeSchedule(liveDeliv, nowMs, { quietHours: liveAsst.quietHours, proactivePreferencesText }),
          inspectActiveBackstageReviewWakeSchedule(liveDeliv, liveBudget, nowMs),
        );
        const quietSched = await inspectDeferredQuietWakeScheduleInTx(tx, { now: nowMs, proactivePreferencesText, ledgerDbPath: host.ledger.dbPath });
        return mergeWakeSchedules(quietSched, liveLease);
      }, BACKGROUND_CONTEXT);
    },
    onWakeDue: async () => {
      inWakeDue++;
      try {
        if (host.reconcileProactiveDeliveries) { await host.reconcileProactiveDeliveries(BACKGROUND_CONTEXT); return; }
        if (!host.onCardAlertNotification) return;
        const proactivePreferencesText = await host.getProactivePreferencesText?.();
        await flushResumedQuietHoursObligations(host.harness, {
          now, proactivePreferencesText, ledgerDbPath: host.ledger.dbPath,
          onItemsChanged: (rev, items) => host.onItemsChanged(rev, items),
          verifySourceEvents: (ids, versions) => host.ledger.verifySourceEvents(ids, versions),
          emitNotification: (ev) => host.onCardAlertNotification!({ situationId: ev.dedupeKey?.replace(/^situation:/, "") ?? ev.id, topicId: ev.topicId, title: "Kulo", summary: ev.summary ?? "提醒事项已恢复", notificationId: ev.id }),
        }, BACKGROUND_CONTEXT);
      } finally { inWakeDue--; }
    },
  });
  const obs = host.harness.observeCommits?.({
    advance: (pub) => {
      let touched = false;
      for (const ch of pub.changes) {
        if (ch.type !== "document" || ch.conversationId !== undefined) continue;
        if (ch.record.kind === ProactiveDeliveryDoc.definition.kind) {
          cachedDeliv = ch.kind === "change" ? (ch.value as unknown as typeof cachedDeliv) : undefined;
          touched = true;
        } else if (ch.record.kind === BackstageBudgetDoc.definition.kind) {
          cachedBudget = ch.kind === "change" ? (ch.value as unknown as BackstageReviewTasksSnapshot) : undefined;
          touched = true;
        } else if (ch.record.kind === AssistantDoc.definition.kind) {
          cachedQh = ch.kind === "change" ? (ch.value as unknown as AssistantDurableState)?.quietHours : undefined;
        }
      }
      if (!touched || inWakeDue > 0) return;
      const merged = mergeWakeSchedules(
        inspectProactiveSendLeaseWakeSchedule(cachedDeliv, now(), { quietHours: cachedQh }),
        inspectActiveBackstageReviewWakeSchedule(cachedDeliv, cachedBudget, now()),
      );
      if (merged.nextWakeAt !== null) sched.hintWakeAt?.(merged.nextWakeAt);
      if (merged.hasDue || merged.nextWakeAt !== null) void sched.sync(false);
    },
    end: () => {},
  });
  return { sync: sched.sync, hintWakeAt: sched.hintWakeAt, close: () => { obs?.detach(); sched.close(); } };
}

export async function flushResumedQuietHoursObligations(
  harness: Harness,
  opts?: {
    now?: number | (() => number); quietHours?: AssistantQuietHours; topicId?: string; proactivePreferencesText?: string;
    ledgerDbPath?: string; wakeService?: { reconcilePendingDeliveries(ctx?: Context): Promise<number> };
    emitNotification?: (ev: MainSessionNotificationEvent) => boolean | void;
    onItemsChanged?: (rev: number, items: AssistantItemView[]) => void; verifySourceEvents?: VerifyProactiveSourceEventsFn;
  },
  ctx: Context = BACKGROUND_CONTEXT,
) {
  const nowFn = () => (typeof opts?.now === "function" ? opts.now() : (opts?.now ?? Date.now()));
  const res = await harness.commit((tx) => drainDeferredQuietHoursObligationsInTx(tx, { now: nowFn(), quietHours: opts?.quietHours, topicId: opts?.topicId, proactivePreferencesText: opts?.proactivePreferencesText, ledgerDbPath: opts?.ledgerDbPath }), ctx);
  if (res.stillQuiet || !res.drained.length) return { ...res, compensated: 0, notified: 0 };
  if (opts?.wakeService) {
    const compensated = await opts.wakeService.reconcilePendingDeliveries(ctx);
    return { ...res, compensated, notified: compensated };
  }
  let compensated = 0, notified = 0;
  for (const { delivery: d } of res.drained) {
    if (!d) continue;
    try {
      const comp = await commitProactiveWakeFailureOrCompensation(harness, {
        recKey: d.key, wakeId: d.wakeId, topicId: d.target, track: d.track, situationId: d.situationId, title: d.title, summary: d.summary,
        receiptKeys: d.receiptKeys, ruleIds: d.ruleIds, reviewOutcome: "uncertain", reason: "quiet_hours_resumed",
        skipAssistantCard: d.skipAssistantCard, ensureCardOnRecovery: d, verifySourceEvents: opts?.verifySourceEvents, now: nowFn,
      }, ctx);
      if (!comp.shouldNotify || !comp.identity) continue;
      const claimed = await claimProactiveNotificationSend(harness, {
        recKey: d.key, expected: comp.identity, verifySourceEvents: opts?.verifySourceEvents,
        proactivePreferencesText: opts?.proactivePreferencesText, quietHours: opts?.quietHours,
        ledgerDbPath: opts?.ledgerDbPath, now: nowFn,
      }, ctx);
      if (!claimed.allowed) continue;
      let confirmed = false;
      try {
        if (comp.itemsChanged && claimed.liveItemsSnap) opts?.onItemsChanged?.(claimed.liveItemsSnap.revision, claimed.liveItemsSnap.items);
        compensated += 1;
        const liveTitle = claimed.title ?? d.title, liveSummary = claimed.summary ?? d.summary;
        const summary = (claimed.privateContext ?? d.privateContext) ? NEUTRAL_HEALTH_NOTIFICATION_SUMMARY_ZH : `${liveTitle}：${liveSummary}`.slice(0, 120);
        const emitted = Boolean(opts?.emitNotification && opts.emitNotification(compact({
          id: comp.identity.notificationId, kind: "assistant_alert" as const, topicId: d.target !== "root" ? d.target : "root",
          summary, privateContext: (claimed.privateContext ?? d.privateContext) ? true : undefined, urgency: "high" as const, soundOverride: true,
          dedupeKey: comp.identity.notificationId, createdAt: nowFn(),
        })) !== false);
        if (emitted) {
          confirmed = await confirmProactiveCompensationNotified(harness, d.key, nowFn, ctx, comp.identity, claimed.sendToken);
        }
      } finally {
        if (!confirmed) await releaseProactiveNotificationSendLease(harness, d.key, claimed.sendToken, ctx, nowFn).catch(() => {});
      }
      if (confirmed) notified += 1;
    } catch {
      // Isolate single obligation errors so remaining resumed items still settle.
    }
  }
  return { ...res, compensated, notified };
}

export async function commitProactiveWakeDirectOutcome(
  harness: Harness,
  p: { recKey: string; wakeId: string; kind: "silent_decided" | "published"; reason: string; publicationRef?: string; wakeEntryId?: number; receiptKeys?: readonly string[]; ruleIds: readonly string[]; now: () => number },
  ctx: Context = BACKGROUND_CONTEXT,
): Promise<void> {
  await harness.commit(async (tx) => {
    const rawTs = p.now(), cur = (await tx.doc(ProactiveDeliveryDoc)).records?.[p.recKey];
    const ts = cur ? Math.max(rawTs, cur.updatedAt ?? 0, cur.createdAt ?? 0) : rawTs;
    const keepPending = Boolean((p.kind === "published" || cur?.isCritical === true) && cur?.notificationPending === true && cur.notifiedAt === undefined);
    const savedNotifId = cur?.notificationId;
    const settled = await settleProactiveDeliveryInTx(tx, p.recKey, {
      reviewOutcome: p.kind === "silent_decided" ? "silent_decided" : "publish_requested",
      disposition: p.kind === "silent_decided" ? "record" : "deliver", deliveryStatus: p.kind === "published" ? "published" : undefined,
      ...(keepPending ? { notificationPending: true, ...(savedNotifId ? { notificationId: savedNotifId } : {}) } : {}),
      outcomeReason: p.reason, publicationRef: p.publicationRef, wakeEntryId: p.wakeEntryId, now: ts,
    });
    if (keepPending && settled && settled.reviewOutcome !== "cancelled" && settled.notifiedAt === undefined) {
      settled.notificationPending = true;
      if (savedNotifId) settled.notificationId ??= savedNotifId;
      settled.updatedAt = Math.max(settled.updatedAt ?? 0, ts);
    }
    await settleEventReceipts(tx, p.receiptKeys, ts, p.ruleIds, p.wakeId);
  }, ctx);
}

export async function reconcilePendingProactiveDeliveries(
  harness: Harness,
  hooks: {
    isClosed: () => boolean;
    now: () => number;
    isContextOnlyInFlight?: (rec: ProactiveDeliveryRecord) => boolean;
    onInFlight: (rec: ProactiveDeliveryRecord) => void;
    onPublishedNotificationPending?: (rec: ProactiveDeliveryRecord, ctx?: Context) => Promise<void>;
    onRecoverPersistedBackstageDraft?: (rec: ProactiveDeliveryRecord, now: number) => Promise<boolean>;
    onFailedOrUncertain: (rec: ProactiveDeliveryRecord, kind: "failed" | "uncertain", reason: string, wakeEntryId?: number, ctx?: Context) => Promise<void | { deferredForLiveDraft?: boolean }>;
    onClockFloorDeferred?: (rec: ProactiveDeliveryRecord, floorAt: number) => void;
    onRecordAttempt?: (rec: ProactiveDeliveryRecord) => void;
    onRecoveryError?: (rec: ProactiveDeliveryRecord, error: unknown) => void;
  },
  ctx: Context = BACKGROUND_CONTEXT,
): Promise<number> {
  if (hooks.isClosed()) return 0;
  const delivSnap = await harness.snapshot(ProactiveDeliveryDoc, ctx);
  const pending = listRecoverableProactiveDeliveries(delivSnap);
  if (!pending.length) return 0;
  let budgetSnap: BackstageReviewTasksSnapshot | undefined, budgetErr: unknown;
  try { budgetSnap = await harness.snapshot(BackstageBudgetDoc, ctx); }
  catch (err) { budgetErr = err; }
  let recovered = 0;
  for (const rec of pending) {
    if (hooks.isClosed()) break;
    try {
      const nowMs = hooks.now(), floorAt = Math.max(rec.updatedAt ?? 0, rec.createdAt ?? 0), effNow = Math.max(nowMs, floorAt);
      const isAlreadyPublished = rec.deliveryStatus === "published" || Boolean(rec.publicationRef);
      const hasFloorGuard = !rec.isCritical && (isAlreadyPublished || rec.deliveryStatus === "deferred" || rec.outcomeReason === "quiet_hours_deferred" || rec.outcomeReason === "offline_deferred");
      if (hasFloorGuard && nowMs < floorAt) {
        hooks.onClockFloorDeferred?.(rec, floorAt);
        continue;
      }
      hooks.onRecordAttempt?.(rec);
      const isCriticalUnconfirmed = rec.isCritical === true && rec.notificationPending === true && rec.notifiedAt === undefined;
      if (rec.notificationPending && rec.notifiedAt === undefined && (isAlreadyPublished || isCriticalUnconfirmed)) {
        if (hooks.onPublishedNotificationPending) { await hooks.onPublishedNotificationPending(rec, ctx); recovered++; }
        continue;
      }
      if (budgetErr !== undefined) throw budgetErr;
      if (rec.notificationPending && rec.notifiedAt === undefined
          && (rec.compensatedAt !== undefined || rec.reviewOutcome === "prepared" || rec.reviewOutcome === "blocked")) {
        const kind = rec.reviewOutcome === "uncertain" ? "uncertain" : "failed";
        await hooks.onFailedOrUncertain(rec, kind, rec.outcomeReason ?? "recovered_pending_notification", rec.wakeEntryId, ctx);
        recovered++;
        continue;
      }
      if (!rec.notificationPending && hasActiveInFlightBackstageReview(budgetSnap, rec, nowMs)) continue;
      if (!rec.notificationPending && hooks.onRecoverPersistedBackstageDraft && hasPersistedBackstageReviewDecision(budgetSnap, rec)) {
        if (await hooks.onRecoverPersistedBackstageDraft(rec, effNow)) recovered++;
        continue;
      }
      const outcome = await inspectWakeTurnOutcome(harness, rec, {
        allowInFlight: true,
        isContextOnlyInFlight: hooks.isContextOnlyInFlight ? () => hooks.isContextOnlyInFlight!(rec) : undefined,
      }, ctx);
      if (outcome.kind === "in_flight") {
        if (rec.submissionId !== undefined) hooks.onInFlight(rec);
        continue;
      }
      if (outcome.kind === "silent_decided" || outcome.kind === "published") {
        await commitProactiveWakeDirectOutcome(harness, {
          recKey: rec.key, wakeId: rec.wakeId, kind: outcome.kind, reason: outcome.reason,
          publicationRef: outcome.publicationRef, wakeEntryId: outcome.wakeEntryId,
          receiptKeys: rec.receiptKeys, ruleIds: rec.ruleIds, now: hooks.now,
        }, ctx);
        recovered++;
        continue;
      }
      const failRes = await hooks.onFailedOrUncertain(rec, outcome.kind === "uncertain" ? "uncertain" : "failed", `recovered_${outcome.reason}`, outcome.wakeEntryId, ctx);
      if (failRes && failRes.deferredForLiveDraft) {
        if (hooks.onRecoverPersistedBackstageDraft) {
          const [freshDeliv, freshBudget] = await Promise.all([harness.snapshot(ProactiveDeliveryDoc, ctx), harness.snapshot(BackstageBudgetDoc, ctx)]);
          const freshRec = freshDeliv?.records?.[rec.key] ?? rec, freshNow = hooks.now();
          if (!hasActiveInFlightBackstageReview(freshBudget, freshRec, freshNow) && hasPersistedBackstageReviewDecision(freshBudget, freshRec)) {
            if (await hooks.onRecoverPersistedBackstageDraft(freshRec, Math.max(freshNow, freshRec.updatedAt ?? 0, freshRec.createdAt ?? 0))) recovered++;
          }
        }
        continue;
      }
      recovered++;
    } catch (err) {
      if (!hooks.onRecoveryError) throw err;
      hooks.onRecoveryError(rec, err);
    }
  }
  return recovered;
}
