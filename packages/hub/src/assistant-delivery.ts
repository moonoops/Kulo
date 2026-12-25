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
  AssistantDoc, NEUTRAL_HEALTH_NOTIFICATION_SUMMARY_ZH, ensureAssistantState, isAssistantAppActive, recordWatchRulesTriggeredInDoc,
  selectActiveAssistantItems, upsertAssistantCardInDoc, type AssistantDurableState, type AssistantSituationRecord,
} from "./assistant-state.js";
import { KuloHttpError } from "./core/errors.js";
import { compact } from "./core/validation.js";
import { assertDeliveryIntent, DeliveryReceiptDoc, type DeliveryAck, type DeliveryIntent, type DeliveryReceipt } from "./delivery-receipts.js";
import { planProblem, reasonText, revisePlan, type PlanAuthority } from "./ongoing-plan.js";
import {
  computeProactiveAuthEpoch, confirmProactiveNotificationInTx, inspectWakeTurnOutcome,
  listRecoverableProactiveDeliveries, ProactiveDeliveryDoc, resolveDeliveryObligationId,
  settleProactiveDeliveryInTx, type ProactiveDeliveryRecord, type ProactiveDeliveryTrack,
} from "./proactive-delivery.js";
import { KuloStateDoc } from "./state.js";
import { createQuietResumeScheduler, type QuietResumeScheduler } from "./quiet-window.js";
import {
  deferProactiveDeliveryForQuietWindowInTx, drainDeferredQuietHoursObligationsInTx,
  evaluateAssistantProactiveAdmission, inspectDeferredQuietWakeScheduleInTx,
  settleFiniteWatchHitInTx, settleQuietHoursMatchedWatchRulesInTx,
} from "./work-continuity.js";

const version = (r: AssistantWatchRule, revision?: number) => computeWatchRuleVersion(r, revision);
export const ruleVersion = (r: AssistantWatchRule) => computeWatchRuleVersion(r, r.plan?.revision ?? 1);
export const sameDispatchRule = (r: AssistantWatchRule, decision?: AssistantDispatch) =>
  decision?.ruleVersions?.[r.id] === (decision?.candidateRules ? ruleVersion(r) : version(r, r.plan?.revision));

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

// A semantic match recovered later may share a target with a mandatory alert.
// Consume those subscriptions once without re-emitting the alert.
export async function addRecoveredMatches(
  tx: Tx, doc: AssistantDurableState, keys: readonly string[], rules: readonly AssistantWatchRule[], topicId: string,
  situationId: string, now: number, available?: PlanAuthority,
) {
  if (!await admitRules(tx, doc, rules, topicId, now, available)) return;
  const added = new Set<string>();
  for (const key of keys) {
    const receipt = await tx.doc(DeliveryReceiptDoc, key, { action: "assistant.event", fingerprint: key });
    if (receipt.phase !== "complete") continue;
    const seen = new Set(Array.isArray(receipt.ack.ruleIds) ? receipt.ack.ruleIds : []);
    for (const r of rules) if (!seen.has(r.id)) { seen.add(r.id); added.add(r.id); }
    receipt.ack.ruleIds = [...seen];
  }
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

function isSingleRecordedRuleStillAuthorized(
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

function filterAuthorizedRecordedRuleIds(
  doc: Readonly<AssistantDurableState>,
  rec: Readonly<ProactiveDeliveryRecord>,
  topicId: string,
  now: number,
): string[] {
  return rec.ruleIds.filter((id) => isSingleRecordedRuleStillAuthorized(doc, rec, id, topicId, now));
}

function areRecordedRulesStillAuthorized(
  doc: Readonly<AssistantDurableState>,
  rec: Readonly<ProactiveDeliveryRecord>,
  topicId: string,
  now: number,
): boolean {
  return rec.ruleIds.length === 0 || filterAuthorizedRecordedRuleIds(doc, rec, topicId, now).length > 0;
}

function pruneSurvivingRecordedRules(curRec: ProactiveDeliveryRecord, survivingIds: readonly string[]): void {
  if (!curRec.ruleIds.length || survivingIds.length === curRec.ruleIds.length) return;
  const keep = new Set(survivingIds);
  curRec.ruleIds = curRec.ruleIds.filter((id) => keep.has(id));
  if (curRec.ruleVersions) {
    curRec.ruleVersions = Object.fromEntries(Object.entries(curRec.ruleVersions).filter(([id]) => keep.has(id)));
  }
}

export type ProactiveSourceEventsVerification = boolean | "alive" | "deleted" | "unavailable";

export type VerifyProactiveSourceEventsFn = (
  ids: readonly string[],
  versions?: Readonly<Record<string, string>>,
  context?: Readonly<Pick<ProactiveDeliveryRecord, "sourceApp" | "situationKey" | "ruleIds" | "target" | "sourceEpochs">>,
) => Promise<ProactiveSourceEventsVerification>;

function normalizeSourceEventsStatus(v: ProactiveSourceEventsVerification): "alive" | "deleted" | "unavailable" {
  if (v === true || v === "alive") return "alive";
  if (v === false || v === "deleted") return "deleted";
  return "unavailable";
}

export interface ProactiveNotificationIdentity {
  obligationId: string;
  generation: number;
  notificationId: string;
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
        const ts = p.now();
        const cur = (await tx.doc(ProactiveDeliveryDoc)).records?.[p.recKey];
        if (cur) {
          cur.title = "[已删除]";
          cur.summary = "";
        }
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
    const ts = p.now();
    const curRec = deliveryDoc.records?.[p.recKey];
    if (!curRec || curRec.reviewOutcome === "cancelled" || (curRec.deliveryStatus === "published" && !curRec.notificationPending)) {
      if (curRec?.reviewOutcome === "cancelled") {
        await settleEventReceipts(tx, p.receiptKeys ?? curRec.receiptKeys, ts, p.ruleIds, p.wakeId);
      }
      return { shouldNotify: false };
    }
    if (p.verifySourceEvents && curRec.sourceEventIds?.length) {
      const stillStatus = normalizeSourceEventsStatus(
        await p.verifySourceEvents(curRec.sourceEventIds, curRec.sourceEventVersions, curRec).catch(() => "unavailable" as const),
      );
      if (stillStatus === "unavailable") return { shouldNotify: false };
      if (stillStatus === "deleted") {
        curRec.title = "[已删除]";
        curRec.summary = "";
        await settleProactiveDeliveryInTx(tx, p.recKey, {
          reviewOutcome: "cancelled", disposition: "record", deliveryStatus: "none",
          outcomeReason: "source_event_deleted", notificationPending: false, wakeEntryId: p.wakeEntryId, now: ts,
        });
        await settleEventReceipts(tx, p.receiptKeys ?? curRec.receiptKeys, ts, p.ruleIds, p.wakeId);
        return { shouldNotify: false };
      }
    }
    const topic = state.topics?.[p.topicId];
    const mappedTopic = state.conversationToTopic?.[String(curRec.conversationId)] ?? "root";
    const liveTopicMatchesSession = Boolean(
      topic
      && topic.deletedAt === undefined
      && !topic.archivedFromRoot
      && !topic.archived
      && Number(topic.conversationId) === curRec.conversationId
      && mappedTopic === p.topicId,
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
    // Phase 1 of two-phase idempotent notification: keep `notificationPending: true` & `deliveryStatus: "owed"`
    // until the host actually emits the notification, preventing crash-after-commit notification loss (MF-10).
    await settleProactiveDeliveryInTx(tx, p.recKey, {
      reviewOutcome: p.reviewOutcome, disposition: "deliver", deliveryStatus: "owed",
      outcomeReason: p.reason, compensatedAt: curRec.compensatedAt ?? ts,
      notificationPending: true, notificationId, wakeEntryId: p.wakeEntryId, now: ts,
    });
    await settleEventReceipts(tx, p.receiptKeys, ts, curRec.ruleIds.length ? curRec.ruleIds : p.ruleIds, p.wakeId);
    return { shouldNotify: true, notificationId, identity, itemsChanged };
  }, ctx);
}

export async function claimProactiveNotificationSend(
  harness: Harness,
  p: {
    recKey: string;
    expected: ProactiveNotificationIdentity;
    verifySourceEvents?: VerifyProactiveSourceEventsFn;
    now: () => number;
  },
  ctx: Context = BACKGROUND_CONTEXT,
): Promise<{
  allowed: boolean;
  title?: string;
  summary?: string;
  privateContext?: boolean;
  identity?: ProactiveNotificationIdentity;
  liveItemsSnap?: { revision: number; items: AssistantItemView[] };
}> {
  return harness.commit(async (tx) => {
    const [deliveryDoc, doc, state] = await Promise.all([tx.doc(ProactiveDeliveryDoc), tx.doc(AssistantDoc), tx.doc(KuloStateDoc)]);
    ensureAssistantState(doc);
    const ts = p.now();
    const curRec = deliveryDoc.records?.[p.recKey];
    if (!curRec || curRec.reviewOutcome === "cancelled" || curRec.supersededAt !== undefined || curRec.supersededByKey !== undefined
        || curRec.notificationPending !== true || curRec.notifiedAt !== undefined || curRec.title === "[已删除]") {
      return { allowed: false };
    }
    const obl = resolveDeliveryObligationId(curRec);
    if (obl !== p.expected.obligationId || curRec.generation !== p.expected.generation || curRec.notificationId !== p.expected.notificationId) {
      return { allowed: false };
    }
    if (p.verifySourceEvents && curRec.sourceEventIds?.length) {
      const st = normalizeSourceEventsStatus(
        await p.verifySourceEvents(curRec.sourceEventIds, curRec.sourceEventVersions, curRec).catch(() => "unavailable" as const),
      );
      if (st === "unavailable") return { allowed: false };
      if (st === "deleted") {
        curRec.title = "[已删除]";
        curRec.summary = "";
        await settleProactiveDeliveryInTx(tx, p.recKey, {
          reviewOutcome: "cancelled", disposition: "record", deliveryStatus: "none",
          outcomeReason: "source_event_deleted", notificationPending: false, now: ts,
        });
        await settleEventReceipts(tx, curRec.receiptKeys, ts, curRec.ruleIds, curRec.wakeId);
        return { allowed: false };
      }
    }
    const topic = state.topics?.[curRec.target];
    const mappedTopic = state.conversationToTopic?.[String(curRec.conversationId)] ?? "root";
    const liveTopicOk = Boolean(
      topic && topic.deletedAt === undefined && !topic.archivedFromRoot && !topic.archived
      && Number(topic.conversationId) === curRec.conversationId && mappedTopic === curRec.target,
    );
    const currentEpoch = computeProactiveAuthEpoch(doc, state, curRec.target, curRec.sourceApp);
    const survivingRuleIds = curRec.ruleIds.length ? filterAuthorizedRecordedRuleIds(doc, curRec, curRec.target, ts) : [];
    if (!isAssistantAppActive(doc, curRec.sourceApp) || !liveTopicOk
        || (curRec.authEpoch !== undefined && curRec.authEpoch !== currentEpoch)
        || (curRec.ruleIds.length > 0 && survivingRuleIds.length === 0)) {
      await settleProactiveDeliveryInTx(tx, p.recKey, {
        reviewOutcome: "cancelled", disposition: "record", deliveryStatus: "none",
        outcomeReason: "compensation_revoked", notificationPending: false, now: ts,
      });
      await settleEventReceipts(tx, curRec.receiptKeys, ts, curRec.ruleIds, curRec.wakeId);
      return { allowed: false };
    }
    if (survivingRuleIds.length > 0) pruneSurvivingRecordedRules(curRec, survivingRuleIds);
    curRec.updatedAt = Math.max(curRec.updatedAt, ts);
    const hasCard = doc.items.some((i) => i.situationId === curRec.situationId);
    return {
      allowed: true,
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
): Promise<boolean> {
  return harness.commit(async (tx) => {
    if (expected) {
      const rec = (await tx.doc(ProactiveDeliveryDoc)).records?.[recKey];
      if (!rec || rec.generation !== expected.generation || rec.notificationId !== expected.notificationId
          || resolveDeliveryObligationId(rec) !== expected.obligationId) {
        return false;
      }
    }
    return confirmProactiveNotificationInTx(tx, recKey, now());
  }, ctx);
}

export interface PendingCardRuleDelivery {
  recKey: string;
  identity: ProactiveNotificationIdentity;
}

export async function settleCardWatchRulesInTx(
  tx: Tx,
  doc: AssistantDurableState,
  p: {
    quietSuppressed: boolean;
    matchedRules: readonly AssistantWatchRule[];
    effectivePreIds: readonly string[];
    hasKeys: boolean;
    expectAlertNotification: boolean;
    isCritical: boolean;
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
    ledgerDbPath?: string;
  },
): Promise<{ quietDeferred: boolean; pendingDeliveries: PendingCardRuleDelivery[]; continuousRules: AssistantWatchRule[] }> {
  if (p.quietSuppressed) {
    if (p.matchedRules.length) {
      await settleQuietHoursMatchedWatchRulesInTx(tx, {
        rules: p.matchedRules, now: p.now, topicId: p.topicId, situationId: p.situationId, situationKey: p.situationKey,
        sourceApp: p.sourceApp, sourceLabel: p.sourceLabel, title: p.title, summary: p.summary, eventIds: p.eventIds,
        quietHours: doc.quietHours, proactivePreferencesText: p.proactivePreferencesText, ledgerDbPath: p.ledgerDbPath,
      });
    }
    return { quietDeferred: true, pendingDeliveries: [], continuousRules: [] };
  }
  const rulesToSettle = p.matchedRules.length
    ? p.matchedRules
    : p.hasKeys
    ? p.effectivePreIds.map((id) => doc.watchRules?.find((r) => r.id === id)).filter((r): r is AssistantWatchRule => Boolean(r))
    : [];
  if (!rulesToSettle.length) return { quietDeferred: false, pendingDeliveries: [], continuousRules: [] };
  let anyQuietDeferred = false;
  const pendingByKey = new Map<string, PendingCardRuleDelivery>();
  const continuousRules: AssistantWatchRule[] = [];
  for (const rule of rulesToSettle) {
    if (rule.mode === "once" || rule.expiresAt !== undefined) {
      const settled = await settleFiniteWatchHitInTx(tx, {
        ruleId: rule.id, now: p.now, wakeId: `watch-card:${rule.id}:${p.situationId}`,
        topicId: p.topicId, situationId: p.situationId, situationKey: p.situationKey,
        sourceApp: p.sourceApp, sourceLabel: p.sourceLabel, title: p.title, summary: p.summary,
        sourceEventIds: p.eventIds, isCritical: p.isCritical, quietHours: doc.quietHours,
        proactivePreferencesText: p.proactivePreferencesText, ledgerDbPath: p.ledgerDbPath,
      });
      if (!settled.settled) continue;
      if (settled.quietDeferred) {
        anyQuietDeferred = true;
        continue;
      }
      const liveRec = (await tx.doc(ProactiveDeliveryDoc)).records?.[settled.delivery.key];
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
    } else {
      if (p.hasKeys || p.matchedRules.length) recordWatchRulesTriggeredInDoc(doc, [rule.id], p.now, p.situationId);
      continuousRules.push(rule);
    }
  }
  return { quietDeferred: anyQuietDeferred, pendingDeliveries: [...pendingByKey.values()], continuousRules };
}

export async function deliverOrDeferCardAlert(
  harness: Harness,
  p: {
    sitId: string; sitKey: string; kind: AssistantItemKind; topicId?: string; targetTopicId: string;
    sourceApp: string; sourceLabel: string; title: string; summary: string; eventIds?: readonly string[];
    isCritical: boolean; track: "requested" | "unrequested"; timezone?: string; ledgerDbPath: string;
    getPreferencesText?: () => string | undefined | Promise<string | undefined>;
    verifySourceEvents?: VerifyProactiveSourceEventsFn;
    pendingDeliveries: readonly PendingCardRuleDelivery[];
    continuousRules: readonly AssistantWatchRule[];
    syncQuietTimer: () => Promise<unknown>;
    onCardAlertNotification?: (i: { situationId: string; topicId?: string; title: string; summary: string; isCritical?: boolean; notificationId?: string }) => boolean | void;
    now: () => number;
  },
  ctx: Context = BACKGROUND_CONTEXT,
): Promise<{ deferredToQuiet: boolean }> {
  if (p.kind !== "alert") return { deferredToQuiet: false };
  const prefsText = p.getPreferencesText ? await p.getPreferencesText() : undefined;
  const effQuiet = p.isCritical
    ? { quiet: false, nextEffectiveWakeAt: null }
    : (await evaluateAssistantProactiveAdmission(harness, {
        ledgerDbPath: p.ledgerDbPath, getPreferencesText: () => prefsText, track: p.track,
        isCritical: p.isCritical, topicId: p.targetTopicId, sourceApp: p.sourceApp,
        title: p.title, summary: p.summary, nowMs: p.now(), timezone: p.timezone,
      }, ctx)).effectiveQuiet;
  if (effQuiet.quiet) {
    if (p.pendingDeliveries.length || p.continuousRules.length) {
      await harness.commit(async (tx) => {
        const ts = p.now();
        for (const pd of p.pendingDeliveries) {
          await deferProactiveDeliveryForQuietWindowInTx(tx, { recKey: pd.recKey, now: ts, quietEndsAt: effQuiet.nextEffectiveWakeAt });
        }
        if (p.continuousRules.length) {
          await settleQuietHoursMatchedWatchRulesInTx(tx, {
            rules: p.continuousRules, now: ts, topicId: p.targetTopicId, situationId: p.sitId, situationKey: p.sitKey,
            sourceApp: p.sourceApp, sourceLabel: p.sourceLabel, title: p.title, summary: p.summary,
            eventIds: p.eventIds, proactivePreferencesText: prefsText, ledgerDbPath: p.ledgerDbPath,
          });
        }
      }, ctx);
      await p.syncQuietTimer();
    }
    return { deferredToQuiet: true };
  }
  if (!p.onCardAlertNotification) return { deferredToQuiet: false };
  if (p.pendingDeliveries.length) {
    const allowed: PendingCardRuleDelivery[] = [];
    let liveTitle = p.title, liveSummary = p.summary;
    for (const pd of p.pendingDeliveries) {
      const claimed = await claimProactiveNotificationSend(harness, {
        recKey: pd.recKey, expected: pd.identity, verifySourceEvents: p.verifySourceEvents, now: p.now,
      }, ctx);
      if (claimed.allowed) {
        allowed.push(pd);
        if (claimed.title) liveTitle = claimed.title;
        if (claimed.summary) liveSummary = claimed.summary;
      }
    }
    if (!allowed.length) return { deferredToQuiet: false };
    const ok = p.onCardAlertNotification(compact({
      situationId: p.sitId, topicId: p.topicId, title: liveTitle, summary: liveSummary,
      isCritical: p.isCritical, notificationId: allowed[0]!.identity.notificationId,
    }));
    if (ok !== false) {
      for (const pd of allowed) {
        await confirmProactiveCompensationNotified(harness, pd.recKey, p.now, ctx, pd.identity);
      }
    }
    return { deferredToQuiet: false };
  }
  const sitStillOpen = (await harness.snapshot(AssistantDoc, ctx))?.situations?.[p.sitId]?.status === "open";
  if (sitStillOpen) {
    p.onCardAlertNotification(compact({ situationId: p.sitId, topicId: p.topicId, title: p.title, summary: p.summary, isCritical: p.isCritical }));
  }
  return { deferredToQuiet: false };
}

export const unclassifiedEventKey = (ev: StoredAssistantEvent) =>
  `unclassified:${ev.appId}:${ev.messageMeta?.chatId || ev.threadHint || ev.id}`;

export function inspectItemDeliveryReceipt<T extends DeliveryAck>(
  r: Readonly<DeliveryReceipt> | undefined, intent: DeliveryIntent, rejectAdmitted: boolean,
): T | undefined {
  if (!r) return undefined;
  assertDeliveryIntent(r, intent);
  if (r.phase === "complete") return r.ack as unknown as T;
  if (rejectAdmitted && r.phase === "admitted") {
    throw new KuloHttpError(409, "action_in_flight_or_unknown", "该动作正在执行或结果未决，请先核对目标应用。");
  }
  return undefined;
}

export async function checkItemDeliveryReceiptInTx<T extends DeliveryAck>(
  tx: Tx, intent: DeliveryIntent | undefined, rejectAdmitted: boolean,
): Promise<T | undefined> {
  if (!intent) return undefined;
  return inspectItemDeliveryReceipt<T>(
    await tx.doc(DeliveryReceiptDoc, intent.key, { fingerprint: intent.fingerprint, action: intent.action }),
    intent,
    rejectAdmitted,
  );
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
  return createQuietResumeScheduler({
    now, isBlocked, setTimer: host.setTimer, clearTimer: host.clearTimer,
    computeNextWakeAt: async (nowMs) => {
      const proactivePreferencesText = await host.getProactivePreferencesText?.();
      return host.harness.commit((tx) => inspectDeferredQuietWakeScheduleInTx(tx, { now: nowMs, proactivePreferencesText, ledgerDbPath: host.ledger.dbPath }), BACKGROUND_CONTEXT);
    },
    onWakeDue: async () => {
      if (host.reconcileProactiveDeliveries) { await host.reconcileProactiveDeliveries(BACKGROUND_CONTEXT); return; }
      if (!host.onCardAlertNotification) return;
      const proactivePreferencesText = await host.getProactivePreferencesText?.();
      await flushResumedQuietHoursObligations(host.harness, {
        now, proactivePreferencesText, ledgerDbPath: host.ledger.dbPath,
        onItemsChanged: (rev, items) => host.onItemsChanged(rev, items),
        verifySourceEvents: (ids, versions) => host.ledger.verifySourceEvents(ids, versions),
        emitNotification: (ev) => host.onCardAlertNotification!({ situationId: ev.dedupeKey?.replace(/^situation:/, "") ?? ev.id, topicId: ev.topicId, title: "Kulo", summary: ev.summary ?? "提醒事项已恢复", notificationId: ev.id }),
      }, BACKGROUND_CONTEXT);
    },
  });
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
    const comp = await commitProactiveWakeFailureOrCompensation(harness, {
      recKey: d.key, wakeId: d.wakeId, topicId: d.target, track: d.track, situationId: d.situationId, title: d.title, summary: d.summary,
      receiptKeys: d.receiptKeys, ruleIds: d.ruleIds, reviewOutcome: "uncertain", reason: "quiet_hours_resumed",
      skipAssistantCard: d.skipAssistantCard, ensureCardOnRecovery: d, verifySourceEvents: opts?.verifySourceEvents, now: nowFn,
    }, ctx);
    if (!comp.shouldNotify || !comp.identity) continue;
    const claimed = await claimProactiveNotificationSend(harness, {
      recKey: d.key, expected: comp.identity, verifySourceEvents: opts?.verifySourceEvents, now: nowFn,
    }, ctx);
    if (!claimed.allowed) continue;
    if (comp.itemsChanged && claimed.liveItemsSnap) opts?.onItemsChanged?.(claimed.liveItemsSnap.revision, claimed.liveItemsSnap.items);
    compensated += 1;
    const liveTitle = claimed.title ?? d.title, liveSummary = claimed.summary ?? d.summary;
    const summary = (claimed.privateContext ?? d.privateContext) ? NEUTRAL_HEALTH_NOTIFICATION_SUMMARY_ZH : `${liveTitle}：${liveSummary}`.slice(0, 120);
    if (opts?.emitNotification && opts.emitNotification(compact({
      id: comp.identity.notificationId, kind: "assistant_alert" as const, topicId: d.target !== "root" ? d.target : "root",
      summary, privateContext: (claimed.privateContext ?? d.privateContext) ? true : undefined, urgency: "high" as const, soundOverride: true,
      dedupeKey: comp.identity.notificationId, createdAt: nowFn(),
    })) !== false) {
      await confirmProactiveCompensationNotified(harness, d.key, nowFn, ctx, comp.identity);
      notified += 1;
    }
  }
  return { ...res, compensated, notified };
}

export async function commitProactiveWakeDirectOutcome(
  harness: Harness,
  p: {
    recKey: string; wakeId: string; kind: "silent_decided" | "published";
    reason: string; publicationRef?: string; wakeEntryId?: number;
    receiptKeys?: readonly string[]; ruleIds: readonly string[]; now: () => number;
  },
  ctx: Context = BACKGROUND_CONTEXT,
): Promise<void> {
  await harness.commit(async (tx) => {
    const ts = p.now();
    await settleProactiveDeliveryInTx(tx, p.recKey, {
      reviewOutcome: p.kind === "silent_decided" ? "silent_decided" : "publish_requested",
      disposition: p.kind === "silent_decided" ? "record" : "deliver",
      deliveryStatus: p.kind === "published" ? "published" : undefined,
      outcomeReason: p.reason, publicationRef: p.publicationRef, wakeEntryId: p.wakeEntryId, now: ts,
    });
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
    onFailedOrUncertain: (rec: ProactiveDeliveryRecord, kind: "failed" | "uncertain", reason: string, wakeEntryId?: number, ctx?: Context) => Promise<void>;
  },
  ctx: Context = BACKGROUND_CONTEXT,
): Promise<number> {
  if (hooks.isClosed()) return 0;
  const pending = listRecoverableProactiveDeliveries(await harness.snapshot(ProactiveDeliveryDoc, ctx));
  let recovered = 0;
  for (const rec of pending) {
    if (hooks.isClosed()) break;
    if (rec.notificationPending && rec.compensatedAt !== undefined && rec.notifiedAt === undefined) {
      const kind = rec.reviewOutcome === "uncertain" ? "uncertain" : "failed";
      await hooks.onFailedOrUncertain(rec, kind, rec.outcomeReason ?? "recovered_pending_notification", rec.wakeEntryId, ctx);
      recovered++;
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
    await hooks.onFailedOrUncertain(rec, outcome.kind === "uncertain" ? "uncertain" : "failed", `recovered_${outcome.reason}`, outcome.wakeEntryId, ctx);
    recovered++;
  }
  return recovered;
}
