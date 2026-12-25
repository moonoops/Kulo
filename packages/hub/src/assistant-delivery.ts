import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Harness, Tx } from "@earendil-works/pi-durable";
import type { AssistantItemView, AssistantWatchRule } from "@kulo/protocol";
import type { AssistantDispatch, SorterRecipient, StoredAssistantEvent } from "./assistant-ledger.js";
import { computeWatchRuleVersion, doesWatchRuleStructurallyMatchEvents } from "./assistant-matter.js";
import {
  AssistantDoc, ensureAssistantState, isAssistantAppActive, recordWatchRulesTriggeredInDoc,
  selectActiveAssistantItems, upsertAssistantCardInDoc, type AssistantDurableState,
} from "./assistant-state.js";
import { DeliveryReceiptDoc } from "./delivery-receipts.js";
import { planProblem, reasonText, revisePlan, type PlanAuthority } from "./ongoing-plan.js";
import {
  computeProactiveAuthEpoch, confirmProactiveNotificationInTx, inspectWakeTurnOutcome,
  listRecoverableProactiveDeliveries, ProactiveDeliveryDoc,
  settleProactiveDeliveryInTx, type ProactiveDeliveryRecord, type ProactiveDeliveryTrack,
} from "./proactive-delivery.js";
import { KuloStateDoc } from "./state.js";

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
  for (const rule of expected) {
    const cur = doc.watchRules?.find((r) => r.id === rule.id);
    if (!cur || (cur.targetTopicId ?? "root") !== target || ruleVersion(cur) !== ruleVersion(rule) || cur.plan?.cancelledAt || cur.plan?.pauseReason ||
      (cur.status !== "active" && !(after && cur.status === "triggered")) ||
      (cur.expiresAt !== undefined && cur.expiresAt <= now)) return false;
    if (eventContext && (eventContext.events?.length || eventContext.sourceApp)) {
      if (!doesWatchRuleStructurallyMatchEvents(cur, eventContext.events ?? [], eventContext.sourceApp)) return false;
    }
    const reason = await planProblem(tx, topic, cur.plan, [], doc, available);
    if (reason) {
      cur.status = "paused";
      revisePlan(cur).pauseReason = reasonText[reason];
      cur.updatedAt = now;
      doc.revision++;
      return false;
    }
  }
  return !topic.assistant || !available || await available(tx, topic);
}

function areRecordedRulesStillAuthorized(
  doc: Readonly<AssistantDurableState>,
  rec: Readonly<ProactiveDeliveryRecord>,
  topicId: string,
  now: number,
): boolean {
  for (const id of rec.ruleIds) {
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
  }
  return true;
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
): Promise<{ shouldNotify: boolean; notificationId?: string; itemsChanged?: { revision: number; items: AssistantItemView[] } }> {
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
    const doc = await tx.doc(AssistantDoc), state = await tx.doc(KuloStateDoc), ts = p.now();
    ensureAssistantState(doc);
    const curRec = (await tx.doc(ProactiveDeliveryDoc)).records?.[p.recKey];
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
    if ((curRec.authEpoch !== undefined && curRec.authEpoch !== currentEpoch)
        || !areRecordedRulesStillAuthorized(doc, curRec, p.topicId, ts)) {
      await settleProactiveDeliveryInTx(tx, p.recKey, {
        reviewOutcome: "cancelled", disposition: "record", deliveryStatus: "none",
        outcomeReason: "compensation_revoked", notificationPending: false, wakeEntryId: p.wakeEntryId, now: ts,
      });
      await settleEventReceipts(tx, p.receiptKeys, ts, p.ruleIds, p.wakeId);
      return { shouldNotify: false };
    }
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
    const notificationId = curRec.notificationId ?? `asst-wake-comp:${curRec.wakeId}:${curRec.generation}`;
    // Phase 1 of two-phase idempotent notification: keep `notificationPending: true` & `deliveryStatus: "owed"`
    // until the host actually emits the notification, preventing crash-after-commit notification loss (MF-10).
    await settleProactiveDeliveryInTx(tx, p.recKey, {
      reviewOutcome: p.reviewOutcome, disposition: "deliver", deliveryStatus: "owed",
      outcomeReason: p.reason, compensatedAt: curRec.compensatedAt ?? ts,
      notificationPending: true, notificationId, wakeEntryId: p.wakeEntryId, now: ts,
    });
    await settleEventReceipts(tx, p.receiptKeys, ts, p.ruleIds, p.wakeId);
    return { shouldNotify: true, notificationId, itemsChanged };
  }, ctx);
}

export async function confirmProactiveCompensationNotified(
  harness: Harness,
  recKey: string,
  now: () => number,
  ctx: Context = BACKGROUND_CONTEXT,
): Promise<boolean> {
  return harness.commit((tx) => confirmProactiveNotificationInTx(tx, recKey, now()), ctx);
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
