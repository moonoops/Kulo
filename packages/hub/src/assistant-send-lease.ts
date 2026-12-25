import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Harness, Tx } from "@earendil-works/pi-durable";
import type { AssistantItemView, AssistantQuietHours, AssistantWatchRule } from "@kulo/protocol";
import { computeWatchRuleVersion } from "./assistant-matter.js";
import {
  AssistantDoc, ensureAssistantState, isAssistantAppActive, selectActiveAssistantItems,
  upsertAssistantCardInDoc, type AssistantDurableState,
} from "./assistant-state.js";
import { DeliveryReceiptDoc } from "./delivery-receipts.js";
import { evaluateProactivePreferencesText } from "./identity-files.js";
import {
  computeProactiveAuthEpoch, confirmProactiveNotificationInTx, ProactiveDeliveryDoc,
  resolveDeliveryObligationId, settleProactiveDeliveryInTx,
  type ProactiveDeliveryRecord, type ProactiveDeliveryTrack,
} from "./proactive-delivery.js";
import { computeQuietHoursEndAfter, evaluateEffectiveQuietWindow } from "./quiet-window.js";
import { KuloStateDoc } from "./state.js";
import { deferProactiveDeliveryForQuietWindowInTx, WorkContinuityDoc } from "./work-continuity.js";
import { resolveProactivePreferencesTextInTx } from "./work-handoff.js";

export const SEND_LEASE_TTL_MS = 30_000;

export type LeasedProactiveDeliveryRecord = ProactiveDeliveryRecord & {
  activeSendToken?: string;
  sendingLeaseUntil?: number;
};

export interface ProactiveNotificationIdentity {
  obligationId: string;
  generation: number;
  notificationId: string;
}

export type ProactiveSourceEventsVerification = boolean | "alive" | "deleted" | "unavailable";

export type VerifyProactiveSourceEventsFn = (
  ids: readonly string[],
  versions?: Readonly<Record<string, string>>,
  context?: Readonly<Pick<ProactiveDeliveryRecord, "sourceApp" | "situationKey" | "ruleIds" | "target" | "sourceEpochs">>,
) => Promise<ProactiveSourceEventsVerification>;

export function normalizeSourceEventsStatus(v: ProactiveSourceEventsVerification): "alive" | "deleted" | "unavailable" {
  if (v === true || v === "alive") return "alive";
  if (v === false || v === "deleted") return "deleted";
  return "unavailable";
}

export const ruleVersion = (r: AssistantWatchRule) => computeWatchRuleVersion(r, r.plan?.revision ?? 1);

export async function settleEventReceipts(
  tx: Tx,
  keys: readonly string[] | undefined,
  at: number,
  ruleIds: readonly string[] = [],
  wakeId?: string,
) {
  if (!keys?.length) return;
  for (const key of keys) {
    const receipt = await tx.doc(DeliveryReceiptDoc, key, { action: "assistant.event", fingerprint: key });
    if (receipt.phase === "complete") continue;
    if (wakeId && receipt.phase === "admitted" && (receipt.ack as { wakeId?: unknown })?.wakeId && (receipt.ack as { wakeId?: unknown }).wakeId !== wakeId) {
      continue;
    }
    receipt.phase = "complete";
    receipt.ack = { deliveredAt: at, ruleIds: [...ruleIds], ...(wakeId ? { wakeId } : {}) };
  }
}

export function isSingleRecordedRuleStillAuthorized(
  doc: Readonly<AssistantDurableState>,
  rec: Readonly<ProactiveDeliveryRecord>,
  id: string,
  topicId: string,
  now: number,
): boolean {
  const cur = doc.watchRules?.find((r) => r.id === id);
  if (!cur || (cur.targetTopicId ?? "root") !== topicId) return false;
  if (cur.plan?.cancelledAt || cur.plan?.pauseReason) return false;
  if (cur.status === "triggered") {
    if (cur.mode !== "once" && cur.expiresAt === undefined) return false;
    if (cur.expiresAt !== undefined && cur.mode === "once" && (cur.lastTriggeredAt ?? rec.createdAt) > cur.expiresAt) return false;
    if (cur.expiresAt !== undefined && cur.mode !== "once" && !rec.preExistingOwed && (cur.lastTriggeredAt ?? rec.createdAt) > cur.expiresAt) return false;
  } else {
    if (cur.status !== "active") return false;
    if (cur.expiresAt !== undefined && cur.expiresAt <= now) return false;
  }
  const expectedVersion = rec.ruleVersions?.[id];
  if (expectedVersion && ruleVersion(cur) !== expectedVersion) return false;
  return true;
}

export function filterAuthorizedRecordedRuleIds(
  doc: Readonly<AssistantDurableState>,
  rec: Readonly<ProactiveDeliveryRecord>,
  topicId: string,
  now: number,
): string[] {
  return rec.ruleIds.filter((id) => isSingleRecordedRuleStillAuthorized(doc, rec, id, topicId, now));
}

export function pruneSurvivingRecordedRules(curRec: ProactiveDeliveryRecord, survivingIds: readonly string[]): void {
  if (!curRec.ruleIds.length || survivingIds.length === curRec.ruleIds.length) return;
  const keep = new Set(survivingIds);
  curRec.ruleIds = curRec.ruleIds.filter((id) => keep.has(id));
  if (curRec.ruleVersions) {
    curRec.ruleVersions = Object.fromEntries(Object.entries(curRec.ruleVersions).filter(([id]) => keep.has(id)));
  }
}

export function clearProactiveSendLease(rec: ProactiveDeliveryRecord | undefined): void {
  if (!rec) return;
  const leased = rec as LeasedProactiveDeliveryRecord;
  delete leased.activeSendToken;
  delete leased.sendingLeaseUntil;
}

function hasActiveSendLeaseOrNotified(
  records: Readonly<Record<string, ProactiveDeliveryRecord>> | undefined,
  expected: ProactiveNotificationIdentity,
  nowMs: number,
): boolean {
  for (const raw of Object.values(records ?? {})) {
    const r = raw as LeasedProactiveDeliveryRecord;
    if (r.generation !== expected.generation || r.notificationId !== expected.notificationId) continue;
    if (resolveDeliveryObligationId(r) !== expected.obligationId) continue;
    if (r.notifiedAt !== undefined) return true;
    if (typeof r.activeSendToken === "string" && r.activeSendToken.length > 0
        && typeof r.sendingLeaseUntil === "number" && r.sendingLeaseUntil > nowMs) {
      return true;
    }
  }
  return false;
}

export async function claimProactiveNotificationSend(
  harness: Harness,
  p: {
    recKey: string;
    expected: ProactiveNotificationIdentity;
    verifySourceEvents?: VerifyProactiveSourceEventsFn;
    getPreferencesText?: () => string | undefined | Promise<string | undefined>;
    proactivePreferencesText?: string;
    quietHours?: AssistantQuietHours;
    ledgerDbPath?: string;
    leaseTtlMs?: number;
    now: () => number;
  },
  ctx: Context = BACKGROUND_CONTEXT,
): Promise<{
  allowed: boolean;
  sendToken?: string;
  deferredToQuiet?: boolean;
  title?: string;
  summary?: string;
  privateContext?: boolean;
  identity?: ProactiveNotificationIdentity;
  liveItemsSnap?: { revision: number; items: AssistantItemView[] };
}> {
  const preDoc = await harness.snapshot(ProactiveDeliveryDoc, ctx);
  const preRec = preDoc?.records?.[p.recKey] as LeasedProactiveDeliveryRecord | undefined;
  if (!preRec || preRec.reviewOutcome === "cancelled" || preRec.supersededAt !== undefined || preRec.supersededByKey !== undefined
      || preRec.notificationPending !== true || preRec.notifiedAt !== undefined || preRec.title === "[已删除]") {
    return { allowed: false };
  }
  if (resolveDeliveryObligationId(preRec) !== p.expected.obligationId
      || preRec.generation !== p.expected.generation
      || preRec.notificationId !== p.expected.notificationId
      || hasActiveSendLeaseOrNotified(preDoc?.records, p.expected, p.now())) {
    return { allowed: false };
  }

  let verifiedStatus: "alive" | "deleted" | "unavailable" = "alive";
  if (p.verifySourceEvents && preRec.sourceEventIds?.length) {
    verifiedStatus = normalizeSourceEventsStatus(
      await p.verifySourceEvents(preRec.sourceEventIds, preRec.sourceEventVersions, preRec).catch(() => "unavailable" as const),
    );
    if (verifiedStatus === "unavailable") return { allowed: false };
  }

  let explicitPrefs = p.proactivePreferencesText;
  let prefsReadFailed = false;
  if (!preRec.isCritical && verifiedStatus === "alive" && p.getPreferencesText) {
    try {
      const loaded = await p.getPreferencesText();
      if (loaded !== undefined) explicitPrefs = loaded;
    } catch {
      prefsReadFailed = true;
    }
  }

  return harness.commit(async (tx) => {
    const [deliveryDoc, doc, state] = await Promise.all([
      tx.doc(ProactiveDeliveryDoc), tx.doc(AssistantDoc), tx.doc(KuloStateDoc), tx.doc(WorkContinuityDoc),
    ]);
    ensureAssistantState(doc);
    let resolvedPrefsText = "";
    const curRec = deliveryDoc.records?.[p.recKey] as LeasedProactiveDeliveryRecord | undefined;
    if (!curRec || curRec.reviewOutcome === "cancelled" || curRec.supersededAt !== undefined || curRec.supersededByKey !== undefined
        || curRec.notificationPending !== true || curRec.notifiedAt !== undefined || curRec.title === "[已删除]") {
      return { allowed: false };
    }
    const obl = resolveDeliveryObligationId(curRec);
    if (obl !== p.expected.obligationId || curRec.generation !== p.expected.generation || curRec.notificationId !== p.expected.notificationId) {
      return { allowed: false };
    }
    const topic = state.topics?.[curRec.target];
    if (!curRec.isCritical && verifiedStatus === "alive" && !prefsReadFailed) {
      try {
        resolvedPrefsText = (await resolveProactivePreferencesTextInTx(tx, {
          explicitText: explicitPrefs, ledgerDbPath: p.ledgerDbPath, projectId: topic?.projectId,
        })).text;
      } catch {
        prefsReadFailed = true;
      }
    }

    const ts = p.now();
    if (hasActiveSendLeaseOrNotified(deliveryDoc.records, p.expected, ts)) {
      return { allowed: false };
    }
    if (verifiedStatus === "deleted") {
      curRec.title = "[已删除]";
      curRec.summary = "";
      clearProactiveSendLease(curRec);
      await settleProactiveDeliveryInTx(tx, p.recKey, {
        reviewOutcome: "cancelled", disposition: "record", deliveryStatus: "none",
        outcomeReason: "source_event_deleted", notificationPending: false, now: ts,
      });
      await settleEventReceipts(tx, curRec.receiptKeys, ts, curRec.ruleIds, curRec.wakeId);
      return { allowed: false };
    }

    const mappedTopic = state.conversationToTopic?.[String(curRec.conversationId)] ?? "root";
    const liveTopicOk = Boolean(
      topic && topic.deletedAt === undefined && !topic.archivedFromRoot && (!topic.archived || curRec.ruleIds.length > 0)
      && Number(topic.conversationId) === curRec.conversationId && mappedTopic === curRec.target,
    );
    const currentEpoch = computeProactiveAuthEpoch(doc, state, curRec.target, curRec.sourceApp);
    const survivingRuleIds = curRec.ruleIds.length ? filterAuthorizedRecordedRuleIds(doc, curRec, curRec.target, ts) : [];
    if (!isAssistantAppActive(doc, curRec.sourceApp) || !liveTopicOk
        || (curRec.authEpoch !== undefined && curRec.authEpoch !== currentEpoch)
        || (curRec.ruleIds.length > 0 && survivingRuleIds.length === 0)) {
      clearProactiveSendLease(curRec);
      await settleProactiveDeliveryInTx(tx, p.recKey, {
        reviewOutcome: "cancelled", disposition: "record", deliveryStatus: "none",
        outcomeReason: "compensation_revoked", notificationPending: false, now: ts,
      });
      await settleEventReceipts(tx, curRec.receiptKeys, ts, curRec.ruleIds, curRec.wakeId);
      return { allowed: false };
    }

    if (!curRec.isCritical) {
      const qh = p.quietHours ?? doc.quietHours;
      const hasAuthorizedWatchRule = survivingRuleIds.length > 0;
      if (!prefsReadFailed) {
        const prefEval = evaluateProactivePreferencesText(resolvedPrefsText, {
          track: curRec.track, isCritical: false, topicId: curRec.target, topicTitle: topic?.title,
          sourceApp: curRec.sourceApp, title: curRec.title, summary: curRec.summary, nowMs: ts, timezone: qh?.timezone,
        });
        if (!prefEval.allowed && prefEval.action !== "defer_quiet_hours") {
          clearProactiveSendLease(curRec);
          await settleProactiveDeliveryInTx(tx, p.recKey, {
            reviewOutcome: "cancelled", disposition: "record", deliveryStatus: "none",
            outcomeReason: prefEval.reason ?? "proactive_preferences_suppressed", notificationPending: false, now: ts,
          });
          await settleEventReceipts(tx, curRec.receiptKeys, ts, survivingRuleIds.length ? survivingRuleIds : curRec.ruleIds, curRec.wakeId);
          return { allowed: false };
        }
        const effQuiet = evaluateEffectiveQuietWindow({
          nowMs: ts, quietHours: qh, proactivePreferencesText: resolvedPrefsText,
          isCritical: false, isWatchRule: hasAuthorizedWatchRule, timezone: qh?.timezone,
        });
        if (effQuiet.quiet || prefEval.action === "defer_quiet_hours") {
          if (survivingRuleIds.length > 0) pruneSurvivingRecordedRules(curRec, survivingRuleIds);
          clearProactiveSendLease(curRec);
          await deferProactiveDeliveryForQuietWindowInTx(tx, { recKey: p.recKey, now: ts, quietEndsAt: effQuiet.nextEffectiveWakeAt });
          await settleEventReceipts(tx, curRec.receiptKeys, ts, curRec.ruleIds, curRec.wakeId);
          return { allowed: false, deferredToQuiet: true };
        }
      } else {
        if (survivingRuleIds.length > 0) pruneSurvivingRecordedRules(curRec, survivingRuleIds);
        clearProactiveSendLease(curRec);
        const fallbackWakeAt = computeQuietHoursEndAfter(qh, ts) ?? (ts + 60_000);
        await deferProactiveDeliveryForQuietWindowInTx(tx, { recKey: p.recKey, now: ts, quietEndsAt: fallbackWakeAt });
        await settleEventReceipts(tx, curRec.receiptKeys, ts, curRec.ruleIds, curRec.wakeId);
        return { allowed: false, deferredToQuiet: true };
      }
    }

    if (survivingRuleIds.length > 0) pruneSurvivingRecordedRules(curRec, survivingRuleIds);
    const sendToken = `send-${randomUUID()}`;
    curRec.activeSendToken = sendToken;
    curRec.sendingLeaseUntil = ts + (p.leaseTtlMs ?? SEND_LEASE_TTL_MS);
    curRec.updatedAt = Math.max(curRec.updatedAt, ts);
    const hasCard = doc.items.some((i) => i.situationId === curRec.situationId);
    return {
      allowed: true,
      sendToken,
      title: curRec.title,
      summary: curRec.summary,
      privateContext: curRec.privateContext,
      identity: p.expected,
      liveItemsSnap: hasCard ? { revision: doc.assistantRevision, items: selectActiveAssistantItems(doc.items, ts) } : undefined,
    };
  }, ctx);
}

export async function confirmProactiveCompensationNotified(
  harness: Harness,
  recKey: string,
  now: () => number,
  ctx: Context = BACKGROUND_CONTEXT,
  expected?: ProactiveNotificationIdentity,
  sendToken?: string,
): Promise<boolean> {
  return harness.commit(async (tx) => {
    const rec = (await tx.doc(ProactiveDeliveryDoc)).records?.[recKey] as LeasedProactiveDeliveryRecord | undefined;
    if (!rec) return false;
    if (expected && (rec.generation !== expected.generation || rec.notificationId !== expected.notificationId
        || resolveDeliveryObligationId(rec) !== expected.obligationId)) {
      return false;
    }
    if (rec.activeSendToken !== undefined || sendToken !== undefined) {
      if (!sendToken || rec.activeSendToken !== sendToken) return false;
    }
    clearProactiveSendLease(rec);
    return confirmProactiveNotificationInTx(tx, recKey, now());
  }, ctx);
}

export async function releaseProactiveNotificationSendLease(
  harness: Harness,
  recKey: string,
  sendToken: string | undefined,
  ctx: Context = BACKGROUND_CONTEXT,
): Promise<void> {
  if (!sendToken) return;
  await harness.commit(async (tx) => {
    const rec = (await tx.doc(ProactiveDeliveryDoc)).records?.[recKey] as LeasedProactiveDeliveryRecord | undefined;
    if (rec && rec.activeSendToken === sendToken && rec.notifiedAt === undefined) {
      clearProactiveSendLease(rec);
    }
  }, ctx);
}

export function hasAuthorizedWakeWatchRule(
  cachedRules: readonly AssistantWatchRule[] | undefined,
  wakeData: unknown,
  nowMs: number,
): boolean {
  const d = wakeData as { matchedRuleIds?: unknown; healthWatchRuleIds?: unknown } | undefined;
  const raw = d?.matchedRuleIds ?? d?.healthWatchRuleIds;
  const rids = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string" && x.length > 0) : [];
  if (!rids.length) return false;
  if (!cachedRules) return true;
  return rids.some((id) => {
    const r = cachedRules.find((x) => x.id === id);
    return Boolean(
      r && !r.plan?.cancelledAt && !r.plan?.pauseReason
      && ((r.status === "active" && (r.expiresAt == null || r.expiresAt > nowMs))
        || (r.status === "triggered" && (r.mode === "once" || r.expiresAt != null))),
    );
  });
}

export async function mergeRecordedWatchRulesForAfterCheckInTx(
  tx: Tx,
  doc: Readonly<AssistantDurableState>,
  topicId: string,
  receiptKeys: readonly string[] | undefined,
  baseRules: readonly AssistantWatchRule[],
): Promise<readonly AssistantWatchRule[]> {
  if (!receiptKeys?.length) return baseRules;
  const pd = await tx.doc(ProactiveDeliveryDoc);
  const keySet = new Set(receiptKeys);
  const extraIds = Object.values(pd.records ?? {})
    .filter((r) => r.target === topicId && r.reviewOutcome !== "cancelled" && !r.supersededAt && r.receiptKeys?.some((rk) => keySet.has(rk)))
    .flatMap((r) => r.ruleIds);
  const extraRules = [...new Set(extraIds)]
    .filter((id) => !baseRules.some((r) => r.id === id))
    .map((id) => doc.watchRules?.find((r) => r.id === id))
    .filter((r): r is AssistantWatchRule => Boolean(r));
  return extraRules.length ? [...baseRules, ...extraRules] : baseRules;
}

export async function commitProactiveWakeFailureOrCompensation(
  harness: Harness,
  p: {
    recKey: string; wakeId: string; topicId: string; track: ProactiveDeliveryTrack;
    situationId: string; title: string; summary: string;
    receiptKeys?: readonly string[]; ruleIds: readonly string[];
    reviewOutcome: "failed" | "uncertain"; reason: string; wakeEntryId?: number;
    skipAssistantCard?: boolean; allowCompensation?: () => Promise<boolean>;
    verifySourceEvents?: VerifyProactiveSourceEventsFn;
    ensureCardOnRecovery?: { situationKey: string; sourceApp: string; sourceLabel: string };
    now: () => number;
  },
  ctx: Context = BACKGROUND_CONTEXT,
): Promise<{
  shouldNotify: boolean;
  notificationId?: string;
  identity?: ProactiveNotificationIdentity;
  itemsChanged?: { revision: number; items: AssistantItemView[] };
}> {
  if (p.track !== "requested") {
    await harness.commit(async (tx) => {
      const ts = p.now();
      await settleProactiveDeliveryInTx(tx, p.recKey, {
        reviewOutcome: p.reviewOutcome, disposition: "deliver", deliveryStatus: p.reviewOutcome,
        outcomeReason: p.reason, notificationPending: false, wakeEntryId: p.wakeEntryId, now: ts,
      });
      await settleEventReceipts(tx, p.receiptKeys, ts, p.ruleIds, p.wakeId);
    }, ctx);
    return { shouldNotify: false };
  }
  const preRec = (await harness.snapshot(ProactiveDeliveryDoc, ctx))?.records?.[p.recKey];
  if (preRec?.reviewOutcome === "cancelled") {
    await harness.commit((tx) => settleEventReceipts(tx, p.receiptKeys ?? preRec.receiptKeys, p.now(), p.ruleIds, p.wakeId), ctx);
    return { shouldNotify: false };
  }
  if (p.verifySourceEvents && preRec?.sourceEventIds?.length) {
    const preStatus = normalizeSourceEventsStatus(
      await p.verifySourceEvents(preRec.sourceEventIds, preRec.sourceEventVersions, preRec).catch(() => "unavailable" as const),
    );
    if (preStatus === "unavailable") return { shouldNotify: false };
    if (preStatus === "deleted") {
      await harness.commit(async (tx) => {
        const ts = p.now(), cur = (await tx.doc(ProactiveDeliveryDoc)).records?.[p.recKey];
        if (cur) { cur.title = "[已删除]"; cur.summary = ""; }
        await settleProactiveDeliveryInTx(tx, p.recKey, {
          reviewOutcome: "cancelled", disposition: "record", deliveryStatus: "none",
          outcomeReason: "source_event_deleted", notificationPending: false, wakeEntryId: p.wakeEntryId, now: ts,
        });
        await settleEventReceipts(tx, p.receiptKeys ?? cur?.receiptKeys, ts, p.ruleIds, p.wakeId);
      }, ctx);
      return { shouldNotify: false };
    }
  }
  if (p.allowCompensation && !(await p.allowCompensation().catch(() => false))) {
    await harness.commit(async (tx) => {
      const ts = p.now();
      await settleProactiveDeliveryInTx(tx, p.recKey, {
        reviewOutcome: "cancelled", disposition: "record", deliveryStatus: "none",
        outcomeReason: "compensation_revoked", notificationPending: false, wakeEntryId: p.wakeEntryId, now: ts,
      });
      await settleEventReceipts(tx, p.receiptKeys, ts, p.ruleIds, p.wakeId);
    }, ctx);
    return { shouldNotify: false };
  }
  return harness.commit(async (tx) => {
    const [doc, state, deliveryDoc] = await Promise.all([tx.doc(AssistantDoc), tx.doc(KuloStateDoc), tx.doc(ProactiveDeliveryDoc)]);
    ensureAssistantState(doc);
    const ts = p.now(), curRec = deliveryDoc.records?.[p.recKey];
    if (!curRec || curRec.reviewOutcome === "cancelled" || (curRec.deliveryStatus === "published" && !curRec.notificationPending)) {
      if (curRec?.reviewOutcome === "cancelled") await settleEventReceipts(tx, p.receiptKeys ?? curRec.receiptKeys, ts, p.ruleIds, p.wakeId);
      return { shouldNotify: false };
    }
    if (p.verifySourceEvents && curRec.sourceEventIds?.length) {
      const stillStatus = normalizeSourceEventsStatus(
        await p.verifySourceEvents(curRec.sourceEventIds, curRec.sourceEventVersions, curRec).catch(() => "unavailable" as const),
      );
      if (stillStatus === "unavailable") return { shouldNotify: false };
      if (stillStatus === "deleted") {
        curRec.title = "[已删除]"; curRec.summary = "";
        await settleProactiveDeliveryInTx(tx, p.recKey, {
          reviewOutcome: "cancelled", disposition: "record", deliveryStatus: "none",
          outcomeReason: "source_event_deleted", notificationPending: false, wakeEntryId: p.wakeEntryId, now: ts,
        });
        await settleEventReceipts(tx, p.receiptKeys ?? curRec.receiptKeys, ts, p.ruleIds, p.wakeId);
        return { shouldNotify: false };
      }
    }
    const topic = state.topics?.[p.topicId], mappedTopic = state.conversationToTopic?.[String(curRec.conversationId)] ?? "root";
    const liveTopicMatchesSession = Boolean(
      topic && topic.deletedAt === undefined && !topic.archivedFromRoot && (!topic.archived || curRec.ruleIds.length > 0)
      && Number(topic.conversationId) === curRec.conversationId && mappedTopic === p.topicId,
    );
    if (!isAssistantAppActive(doc, curRec.sourceApp) || !liveTopicMatchesSession) {
      await settleProactiveDeliveryInTx(tx, p.recKey, {
        reviewOutcome: "cancelled", disposition: "record", deliveryStatus: "none",
        outcomeReason: "target_or_source_inactive", notificationPending: false, wakeEntryId: p.wakeEntryId, now: ts,
      });
      await settleEventReceipts(tx, p.receiptKeys, ts, p.ruleIds, p.wakeId);
      return { shouldNotify: false };
    }
    const currentEpoch = computeProactiveAuthEpoch(doc, state, p.topicId, curRec.sourceApp);
    const survivingRuleIds = curRec.ruleIds.length ? filterAuthorizedRecordedRuleIds(doc, curRec, p.topicId, ts) : [];
    if ((curRec.authEpoch !== undefined && curRec.authEpoch !== currentEpoch)
        || (curRec.ruleIds.length > 0 && survivingRuleIds.length === 0)) {
      await settleProactiveDeliveryInTx(tx, p.recKey, {
        reviewOutcome: "cancelled", disposition: "record", deliveryStatus: "none",
        outcomeReason: "compensation_revoked", notificationPending: false, wakeEntryId: p.wakeEntryId, now: ts,
      });
      await settleEventReceipts(tx, p.receiptKeys, ts, p.ruleIds, p.wakeId);
      return { shouldNotify: false };
    }
    if (survivingRuleIds.length > 0) pruneSurvivingRecordedRules(curRec, survivingRuleIds);
    let itemsChanged: { revision: number; items: AssistantItemView[] } | undefined;
    const cardSeed = p.ensureCardOnRecovery ?? { situationKey: curRec.situationKey, sourceApp: curRec.sourceApp, sourceLabel: curRec.sourceLabel };
    if (!p.skipAssistantCard && !doc.items.some((i) => i.situationId === p.situationId)) {
      upsertAssistantCardInDoc(doc, {
        situationId: p.situationId, situationKey: cardSeed.situationKey, kind: "alert",
        sourceApp: cardSeed.sourceApp, sourceLabel: cardSeed.sourceLabel,
        title: curRec.title || p.title, summary: curRec.summary || p.summary,
        linkedTopicId: p.topicId === "root" ? undefined : p.topicId, now: ts,
      });
      itemsChanged = { revision: doc.assistantRevision, items: selectActiveAssistantItems(doc.items, ts) };
    }
    const obligationId = resolveDeliveryObligationId(curRec);
    const hasWakeCollision = curRec.wakeId.startsWith("watch-")
      || Object.values(deliveryDoc.records ?? {}).some((o) => o.wakeId === curRec.wakeId && resolveDeliveryObligationId(o) !== obligationId);
    const notificationId = curRec.notificationId ?? `asst-wake-comp:${hasWakeCollision ? obligationId : curRec.wakeId}:${curRec.generation}`;
    const identity: ProactiveNotificationIdentity = { obligationId, generation: curRec.generation, notificationId };
    await settleProactiveDeliveryInTx(tx, p.recKey, {
      reviewOutcome: p.reviewOutcome, disposition: "deliver", deliveryStatus: "owed",
      outcomeReason: p.reason, compensatedAt: curRec.compensatedAt ?? ts,
      notificationPending: true, notificationId, wakeEntryId: p.wakeEntryId, now: ts,
    });
    await settleEventReceipts(tx, p.receiptKeys, ts, curRec.ruleIds.length ? curRec.ruleIds : p.ruleIds, p.wakeId);
    return { shouldNotify: true, notificationId, identity, itemsChanged };
  }, ctx);
}
