import { createHash, randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { InboxDoc, type ConversationId, type EntryId, type Harness, type Tx } from "@earendil-works/pi-durable";
import type { AssistantItemView, AssistantQuietHours, AssistantWatchRule } from "@kulo/protocol";
import { isRecord } from "./core/validation.js";
import {
  AssistantDoc, ensureAssistantState, hasMutedAssistantApp, isAssistantAppActive, selectActiveAssistantItems,
  upsertAssistantCardInDoc, type AssistantDurableState,
} from "./assistant-state.js";
import { BackstageBudgetDoc } from "./backstage-review.js";
import { DeliveryReceiptDoc } from "./delivery-receipts.js";
import { evaluateProactivePreferencesText } from "./identity-files.js";
import { findMatchingForgottenTerm } from "./personality.js";
import { forgottenForScope, PersonalityDoc } from "./personality-doc.js";
import {
  computeProactiveAuthEpoch, confirmProactiveNotificationInTx, extractPublicationPlainText, ProactiveDeliveryDoc,
  resolveDeliveryObligationId, settleProactiveDeliveryInTx,
  type ProactiveDeliveryRecord, type ProactiveDeliveryTrack,
} from "./proactive-delivery.js";
import { computeQuietHoursEndAfter, evaluateEffectiveQuietWindow } from "./quiet-window.js";
import { CoordinatorEventEntry, KuloStateDoc, type KuloDurableState } from "./state.js";
import { getObservedConnectorEpoch } from "./subconscious-tending.js";
import {
  deferProactiveDeliveryForQuietWindowInTx, hasAuthorizedQuietExemptRecordedRule,
  hasPersistedDeferredBackstageDraft, isLiveWatchRuleQuietExemptAuthorized, ruleVersion, WorkContinuityDoc,
} from "./work-continuity.js";
import { resolveProactivePreferencesTextInTx } from "./work-handoff.js";

export { hasAuthorizedQuietExemptRecordedRule, hasPersistedDeferredBackstageDraft, isLiveWatchRuleQuietExemptAuthorized, ruleVersion };

export const SEND_LEASE_TTL_MS = 30_000;
export const BACKSTAGE_REVIEW_LEASE_TTL_MS = 60_000;
export const RECOVERY_RETRY_BACKOFF_MS = 5_000;

export type BackstageReviewTasksSnapshot = Readonly<{
  reviewTasks?: Readonly<Record<string, {
    candidateKey?: string; status?: string; deliveryRecordKey?: string; wakeId?: string; topicId?: string;
    lastOutcome?: string; lastDisposition?: string; outcomeReason?: string; draftText?: string; updatedAt?: number;
  }>>;
}>;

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

export const healthWakeId = (k: string) => `wake-health-${createHash("sha256").update(k).digest("hex")}`;

export async function committedHealthRules(tx: Tx, convId: ConversationId, wakeId: string): Promise<string[] | undefined> {
  const prior = await tx.submissionByRequest(convId, `kulo:assistant-wake:${wakeId}`);
  if (!prior) return undefined;
  if (prior.type !== "input" && prior.type !== "write") throw new Error("Health wake request ID conflict");
  const entry = prior.entry !== undefined
    ? await tx.entry(prior.entry) : (await tx.doc(InboxDoc, convId)).items.find((x) => x.id === prior.id)?.entry;
  const d = entry?.data as { wakeId?: unknown; eventKind?: unknown; privateContext?: unknown; healthWatchRuleIds?: unknown } | undefined;
  if (entry?.kind !== CoordinatorEventEntry.kind || d?.eventKind !== "assistant_proactive_wake" || d.wakeId !== wakeId ||
      d.privateContext !== true || !Array.isArray(d.healthWatchRuleIds) || !d.healthWatchRuleIds.every((id) => typeof id === "string")) {
    throw new Error("Health wake entry mismatch");
  }
  return d.healthWatchRuleIds;
}

export const readCommittedHealthWatchRuleIds = (harness: Pick<Harness, "commit">, convId: ConversationId, key: string) =>
  harness.commit((tx) => committedHealthRules(tx, convId, healthWakeId(key)), BACKGROUND_CONTEXT);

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

const isHealthSourceId = (appId: string): boolean => {
  const n = appId.trim().toLowerCase();
  return n === "apple-health" || n === "com.apple.health" || n.startsWith("health:");
};

function doesBackstageReviewTaskMatchDelivery(
  t: { candidateKey?: string; deliveryRecordKey?: string; wakeId?: string; topicId?: string } | undefined,
  rec: Readonly<Pick<ProactiveDeliveryRecord, "key" | "wakeId" | "target">>,
): boolean {
  if (!t) return false;
  const matchesKey = Boolean(
    (t.deliveryRecordKey && t.deliveryRecordKey === rec.key)
    || t.candidateKey === rec.key
    || t.candidateKey === rec.wakeId
    || t.candidateKey === `wake:assistant_wake:${rec.wakeId}`
    || t.candidateKey === `backstage-wake:${rec.wakeId}`,
  );
  const matchesWake = Boolean(t.wakeId && t.wakeId === rec.wakeId && (!t.topicId || t.topicId === rec.target));
  return matchesKey || matchesWake;
}

export function hasActiveInFlightBackstageReview(
  budgetSnap: BackstageReviewTasksSnapshot | undefined,
  rec: Readonly<Pick<ProactiveDeliveryRecord, "key" | "wakeId" | "target">>,
  nowMs: number,
  leaseTtlMs = BACKSTAGE_REVIEW_LEASE_TTL_MS,
): boolean {
  for (const t of Object.values(budgetSnap?.reviewTasks ?? {})) {
    if (!t || t.status !== "in_flight" || t.outcomeReason === "quiet_hours_deferred" || typeof t.updatedAt !== "number") continue;
    if (nowMs - t.updatedAt >= leaseTtlMs) continue;
    if (doesBackstageReviewTaskMatchDelivery(t, rec)) return true;
  }
  return false;
}

export function hasPersistedBackstageReviewDecision(
  budgetSnap: BackstageReviewTasksSnapshot | undefined,
  rec: Readonly<Pick<ProactiveDeliveryRecord, "key" | "wakeId" | "target">>,
): boolean {
  if (hasPersistedDeferredBackstageDraft(rec as ProactiveDeliveryRecord)) return true;
  for (const t of Object.values(budgetSnap?.reviewTasks ?? {})) {
    if (!t || t.status === "settled" || !doesBackstageReviewTaskMatchDelivery(t, rec)) continue;
    if (t.lastOutcome === "publish_requested" || t.lastOutcome === "prepared" || t.lastOutcome === "silent_decided") {
      return true;
    }
  }
  return false;
}

export function inspectActiveBackstageReviewWakeSchedule(
  delivSnap: Readonly<{ records?: Record<string, ProactiveDeliveryRecord> }> | undefined,
  budgetSnap: BackstageReviewTasksSnapshot | undefined,
  nowMs: number,
  leaseTtlMs = BACKSTAGE_REVIEW_LEASE_TTL_MS,
  retryMap?: ReadonlyMap<string, number>,
): { hasDue: boolean; nextWakeAt: number | null } {
  let hasDue = false;
  let nextWakeAt: number | null = null;
  for (const rec of Object.values(delivSnap?.records ?? {})) {
    if (rec.reviewOutcome === "cancelled" || rec.supersededAt !== undefined || rec.supersededByKey !== undefined
        || (rec.notificationPending === true && rec.compensatedAt !== undefined)
        || (rec.reviewOutcome !== "pending" && rec.reviewOutcome !== "needs_evidence")) {
      continue;
    }
    const retryUntil = retryMap?.get(rec.key);
    if (retryUntil !== undefined && retryUntil > nowMs) continue;
    let hasActiveLease = false, hasExpiredLease = false;
    for (const t of Object.values(budgetSnap?.reviewTasks ?? {})) {
      if (!t || t.status !== "in_flight" || typeof t.updatedAt !== "number") continue;
      const matchesKey = Boolean((t.deliveryRecordKey && t.deliveryRecordKey === rec.key) || t.candidateKey === rec.key || t.candidateKey === rec.wakeId || t.candidateKey === `wake:assistant_wake:${rec.wakeId}` || t.candidateKey === `backstage-wake:${rec.wakeId}`);
      const matchesWake = Boolean(t.wakeId && t.wakeId === rec.wakeId && (!t.topicId || t.topicId === rec.target));
      if (!matchesKey && !matchesWake) continue;
      const expiresAt = t.updatedAt + leaseTtlMs;
      if (expiresAt > nowMs) {
        hasActiveLease = true;
        nextWakeAt = nextWakeAt === null ? expiresAt : Math.min(nextWakeAt, expiresAt);
      } else {
        hasExpiredLease = true;
      }
    }
    if (hasExpiredLease && !hasActiveLease) hasDue = true;
  }
  return { hasDue, nextWakeAt };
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

const hasNonCritWallClockFloor = (r: Readonly<ProactiveDeliveryRecord>): boolean =>
  !r.isCritical && (
    r.deliveryStatus === "published" || Boolean(r.publicationRef) || r.deliveryStatus === "deferred"
    || r.outcomeReason === "quiet_hours_deferred" || r.outcomeReason === "offline_deferred"
  );

export function inspectProactiveSendLeaseWakeSchedule(
  delivSnap: Readonly<{ records?: Record<string, ProactiveDeliveryRecord> }> | undefined,
  nowMs: number,
  quietOpts?: { quietHours?: AssistantQuietHours; proactivePreferencesText?: string | null },
): { hasDue: boolean; nextWakeAt: number | null } {
  let hasDue = false;
  let nextWakeAt: number | null = null;
  const qh = quietOpts?.quietHours, prefs = quietOpts?.proactivePreferencesText;
  for (const raw of Object.values(delivSnap?.records ?? {})) {
    const r = raw as LeasedProactiveDeliveryRecord;
    if (r.reviewOutcome === "cancelled" || r.supersededAt !== undefined || r.supersededByKey !== undefined
        || r.disposition === "wake_owner" || r.notificationPending !== true || r.notifiedAt !== undefined
        || r.title === "[已删除]") {
      continue;
    }
    if (hasNonCritWallClockFloor(r)) {
      const floorAt = Math.max(r.updatedAt ?? 0, r.createdAt ?? 0);
      if (nowMs < floorAt) {
        const qEnd = evaluateEffectiveQuietWindow({
          nowMs, quietHours: qh, proactivePreferencesText: prefs, isCritical: false, isWatchRule: false, timezone: qh?.timezone,
        }).nextEffectiveWakeAt ?? computeQuietHoursEndAfter(qh, nowMs) ?? 0;
        const dueAt = Math.max(floorAt, qEnd);
        nextWakeAt = nextWakeAt === null ? dueAt : Math.min(nextWakeAt, dueAt);
        continue;
      }
    }
    if (typeof r.activeSendToken === "string" && r.activeSendToken.length > 0 && typeof r.sendingLeaseUntil === "number") {
      if (r.sendingLeaseUntil <= nowMs) {
        hasDue = true;
      } else {
        nextWakeAt = nextWakeAt === null ? r.sendingLeaseUntil : Math.min(nextWakeAt, r.sendingLeaseUntil);
      }
    }
  }
  return { hasDue, nextWakeAt };
}

export function inspectRetryWakeScheduleMap(
  retryMap: Map<string, number>,
  delivSnap: Readonly<{ records?: Record<string, ProactiveDeliveryRecord> }> | undefined,
  nowMs: number,
): { hasDue: boolean; nextWakeAt: number | null } {
  let hasDue = false;
  let nextWakeAt: number | null = null;
  for (const [recKey, dueAt] of retryMap) {
    const r = delivSnap?.records?.[recKey];
    if (!r || r.reviewOutcome === "cancelled" || r.supersededAt !== undefined || r.notifiedAt !== undefined) {
      retryMap.delete(recKey);
      continue;
    }
    if (dueAt <= nowMs) hasDue = true;
    else nextWakeAt = nextWakeAt === null ? dueAt : Math.min(nextWakeAt, dueAt);
  }
  return { hasDue, nextWakeAt };
}

export function mergeWakeSchedules(
  a: { hasDue: boolean; nextWakeAt: number | null },
  b: { hasDue: boolean; nextWakeAt: number | null },
): { hasDue: boolean; nextWakeAt: number | null } {
  const nextWakeAt = a.nextWakeAt !== null && b.nextWakeAt !== null
    ? Math.min(a.nextWakeAt, b.nextWakeAt)
    : (a.nextWakeAt ?? b.nextWakeAt);
  return { hasDue: a.hasDue || b.hasDue, nextWakeAt };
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

function areSupplementarySourceEpochsLive(
  harness: Harness, doc: Readonly<AssistantDurableState>, state: Readonly<KuloDurableState>,
  rec: Readonly<ProactiveDeliveryRecord>,
): boolean {
  if (!rec.sourceEpochs) return true;
  for (const [k, expectedVal] of Object.entries(rec.sourceEpochs)) {
    if (k.startsWith("supp_auth:")) {
      const src = k.slice(10).trim();
      if (!src) continue;
      const base = src.includes(":") ? src.split(":")[0]! : src;
      if ((!src.toLowerCase().startsWith("kulo:") && (!isAssistantAppActive(doc, src) || hasMutedAssistantApp(doc.mutedApps, src, base)))
          || computeProactiveAuthEpoch(doc, state, rec.target, src) !== expectedVal) return false;
    } else if (k.startsWith("supp_obs:")) {
      const src = k.slice(9).trim();
      if (!src) continue;
      const base = src.includes(":") ? src.split(":")[0]! : src;
      if ((!src.toLowerCase().startsWith("kulo:") && (!isAssistantAppActive(doc, src) || hasMutedAssistantApp(doc.mutedApps, src, base)))
          || String(getObservedConnectorEpoch(harness, doc, src)) !== expectedVal) return false;
    }
  }
  return true;
}

function parsePubRefEntryId(pubRef: string | undefined, expectedConvId: number): number | undefined {
  const m = pubRef ? /^pub:(\d+):(\d+)$/.exec(pubRef.trim()) : null;
  return m && Number(m[1]) === expectedConvId && Number(m[2]) > 0 ? Number(m[2]) : undefined;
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
  publishedText?: string;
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
  const preNow = p.now();
  if (resolveDeliveryObligationId(preRec) !== p.expected.obligationId
      || preRec.generation !== p.expected.generation
      || preRec.notificationId !== p.expected.notificationId
      || hasActiveSendLeaseOrNotified(preDoc?.records, p.expected, preNow)) {
    return { allowed: false };
  }
  if (hasNonCritWallClockFloor(preRec) && preNow < Math.max(preRec.updatedAt ?? 0, preRec.createdAt ?? 0)) {
    return { allowed: false, deferredToQuiet: true };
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
    const [deliveryDoc, doc, state, , personalDoc] = await Promise.all([
      tx.doc(ProactiveDeliveryDoc), tx.doc(AssistantDoc), tx.doc(KuloStateDoc), tx.doc(WorkContinuityDoc), tx.doc(PersonalityDoc),
    ]);
    const curRec = deliveryDoc.records?.[p.recKey] as LeasedProactiveDeliveryRecord | undefined;
    const pubEid = curRec ? parsePubRefEntryId(curRec.publicationRef, curRec.conversationId) : undefined;
    const pubEntry = pubEid !== undefined ? await tx.entry(pubEid as EntryId).catch(() => undefined) : undefined;
    const publishedText = curRec && pubEntry ? extractPublicationPlainText(pubEntry, { conversationId: curRec.conversationId })?.text : undefined;
    if (!curRec || curRec.reviewOutcome === "cancelled" || curRec.supersededAt !== undefined || curRec.supersededByKey !== undefined
        || curRec.notificationPending !== true || curRec.notifiedAt !== undefined || curRec.title === "[已删除]") {
      return { allowed: false };
    }
    const obl = resolveDeliveryObligationId(curRec);
    if (obl !== p.expected.obligationId || curRec.generation !== p.expected.generation || curRec.notificationId !== p.expected.notificationId) {
      return { allowed: false };
    }
    const topic = state.topics?.[curRec.target];
    let resolvedPrefsText = "";
    if (!curRec.isCritical && verifiedStatus === "alive" && !prefsReadFailed) {
      try {
        resolvedPrefsText = (await resolveProactivePreferencesTextInTx(tx, {
          explicitText: explicitPrefs, ledgerDbPath: p.ledgerDbPath, projectId: topic?.projectId,
        })).text;
      } catch {
        prefsReadFailed = true;
      }
    }
    ensureAssistantState(doc);

    const ts = p.now();
    const floorAt = Math.max(curRec.updatedAt ?? 0, curRec.createdAt ?? 0);
    const effNow = Math.max(ts, floorAt);
    if (hasNonCritWallClockFloor(curRec) && ts < floorAt) {
      return { allowed: false, deferredToQuiet: true };
    }
    if (hasActiveSendLeaseOrNotified(deliveryDoc.records, p.expected, ts)) {
      return { allowed: false };
    }
    const isAlreadyPublished = curRec.deliveryStatus === "published" || Boolean(curRec.publicationRef);
    const blockNotificationInTx = async (reason: string, scrubDeleted = false) => {
      if (scrubDeleted) { curRec.title = "[已删除]"; curRec.summary = ""; }
      clearProactiveSendLease(curRec);
      if (isAlreadyPublished && !scrubDeleted) {
        delete curRec.notificationPending;
        curRec.outcomeReason = reason;
        curRec.updatedAt = Math.max(curRec.updatedAt ?? 0, effNow);
      } else {
        await settleProactiveDeliveryInTx(tx, p.recKey, {
          reviewOutcome: "cancelled", disposition: "record", deliveryStatus: "none",
          outcomeReason: reason, notificationPending: false, now: effNow,
        });
      }
      await settleEventReceipts(tx, curRec.receiptKeys, effNow, curRec.ruleIds, curRec.wakeId);
      return { allowed: false as const };
    };
    if (verifiedStatus === "deleted") {
      return blockNotificationInTx("source_event_deleted", true);
    }

    const terms = curRec.privateContext ? [] : forgottenForScope(personalDoc, topic?.projectId ?? null, "relationship");
    if (terms.length > 0 && [curRec.title, curRec.summary, curRec.sourceLabel, publishedText].some((txt) => Boolean(txt && findMatchingForgottenTerm(txt, terms)))) {
      return blockNotificationInTx("forgotten_term_revoked");
    }
    if (!areSupplementarySourceEpochsLive(harness, doc, state, curRec)) {
      return blockNotificationInTx("supplementary_evidence_revoked");
    }

    const mappedTopic = state.conversationToTopic?.[String(curRec.conversationId)] ?? "root";
    const liveTopicOk = Boolean(
      topic && topic.deletedAt === undefined && !topic.archivedFromRoot && (!topic.archived || curRec.ruleIds.length > 0)
      && Number(topic.conversationId) === curRec.conversationId && mappedTopic === curRec.target,
    );
    const currentEpoch = computeProactiveAuthEpoch(doc, state, curRec.target, curRec.sourceApp);
    const survivingRuleIds = curRec.ruleIds.length ? filterAuthorizedRecordedRuleIds(doc, curRec, curRec.target, effNow) : [];
    if (!isAssistantAppActive(doc, curRec.sourceApp) || !liveTopicOk
        || (curRec.authEpoch !== undefined && curRec.authEpoch !== currentEpoch)
        || (curRec.ruleIds.length > 0 && survivingRuleIds.length === 0)) {
      return blockNotificationInTx("compensation_revoked");
    }

    if (!curRec.isCritical) {
      const qh = p.quietHours ?? doc.quietHours;
      const hasAuthorizedWatchRule = survivingRuleIds.length > 0
        && hasAuthorizedQuietExemptRecordedRule(doc, curRec, curRec.target, effNow);
      if (!prefsReadFailed) {
        const evalPrefAt = (atMs: number) => evaluateProactivePreferencesText(resolvedPrefsText, {
          track: curRec.track, isCritical: false, topicId: curRec.target, topicTitle: topic?.title,
          sourceApp: curRec.sourceApp, title: curRec.title, summary: publishedText ?? curRec.summary, nowMs: atMs, timezone: qh?.timezone,
        });
        const prefEval = evalPrefAt(effNow), prefNow = ts !== effNow ? evalPrefAt(ts) : prefEval;
        if (!prefEval.allowed && prefEval.action !== "defer_quiet_hours") {
          if (survivingRuleIds.length > 0) pruneSurvivingRecordedRules(curRec, survivingRuleIds);
          return blockNotificationInTx(prefEval.reason ?? "proactive_preferences_suppressed");
        }
        if (!prefNow.allowed && prefNow.action !== "defer_quiet_hours") {
          if (survivingRuleIds.length > 0) pruneSurvivingRecordedRules(curRec, survivingRuleIds);
          return blockNotificationInTx(prefNow.reason ?? "proactive_preferences_suppressed");
        }
        const effQuiet = evaluateEffectiveQuietWindow({
          nowMs: effNow, quietHours: qh, proactivePreferencesText: resolvedPrefsText,
          isCritical: false, isWatchRule: hasAuthorizedWatchRule, timezone: qh?.timezone,
        });
        const nowQuiet = ts !== effNow ? evaluateEffectiveQuietWindow({
          nowMs: ts, quietHours: qh, proactivePreferencesText: resolvedPrefsText,
          isCritical: false, isWatchRule: hasAuthorizedWatchRule, timezone: qh?.timezone,
        }) : effQuiet;
        if (effQuiet.quiet || nowQuiet.quiet || prefEval.action === "defer_quiet_hours" || prefNow.action === "defer_quiet_hours") {
          if (survivingRuleIds.length > 0) pruneSurvivingRecordedRules(curRec, survivingRuleIds);
          clearProactiveSendLease(curRec);
          const quietEndsAt = Math.max(effQuiet.nextEffectiveWakeAt ?? 0, nowQuiet.nextEffectiveWakeAt ?? 0) || undefined;
          await deferProactiveDeliveryForQuietWindowInTx(tx, { recKey: p.recKey, now: effNow, quietEndsAt });
          await settleEventReceipts(tx, curRec.receiptKeys, effNow, curRec.ruleIds, curRec.wakeId);
          return { allowed: false, deferredToQuiet: true };
        }
      } else {
        if (survivingRuleIds.length > 0) pruneSurvivingRecordedRules(curRec, survivingRuleIds);
        clearProactiveSendLease(curRec);
        const fallbackWakeAt = computeQuietHoursEndAfter(qh, effNow) ?? (effNow + 60_000);
        await deferProactiveDeliveryForQuietWindowInTx(tx, { recKey: p.recKey, now: effNow, quietEndsAt: fallbackWakeAt });
        await settleEventReceipts(tx, curRec.receiptKeys, effNow, curRec.ruleIds, curRec.wakeId);
        return { allowed: false, deferredToQuiet: true };
      }
    }

    if (survivingRuleIds.length > 0) pruneSurvivingRecordedRules(curRec, survivingRuleIds);
    if (isAlreadyPublished && curRec.outcomeReason === "quiet_hours_deferred") {
      if (curRec.publicationRef) curRec.deliveryStatus = "published";
      curRec.outcomeReason = "offline_deferred";
    }
    const sendToken = `send-${randomUUID()}`;
    curRec.activeSendToken = sendToken;
    curRec.sendingLeaseUntil = ts + (p.leaseTtlMs ?? SEND_LEASE_TTL_MS);
    curRec.updatedAt = Math.max(curRec.updatedAt ?? 0, effNow);
    const hasCard = doc.items.some((i) => i.situationId === curRec.situationId);
    return {
      allowed: true,
      sendToken,
      title: curRec.title,
      summary: curRec.summary,
      ...(publishedText ? { publishedText } : {}),
      privateContext: curRec.privateContext,
      identity: p.expected,
      liveItemsSnap: hasCard ? { revision: doc.assistantRevision, items: selectActiveAssistantItems(doc.items, effNow) } : undefined,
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
    if (!rec || rec.reviewOutcome === "cancelled" || rec.supersededAt !== undefined
        || rec.supersededByKey !== undefined || rec.title === "[已删除]") {
      return false;
    }
    if (expected && (rec.generation !== expected.generation || rec.notificationId !== expected.notificationId
        || resolveDeliveryObligationId(rec) !== expected.obligationId)) {
      return false;
    }
    const ts = now();
    if (!sendToken || rec.activeSendToken !== sendToken
        || typeof rec.sendingLeaseUntil !== "number" || ts >= rec.sendingLeaseUntil) {
      return false;
    }
    const effNow = Math.max(ts, rec.updatedAt ?? 0, rec.createdAt ?? 0);
    clearProactiveSendLease(rec);
    const ok = await confirmProactiveNotificationInTx(tx, recKey, effNow);
    if (ok) rec.updatedAt = Math.max(rec.updatedAt ?? 0, effNow);
    return ok;
  }, ctx);
}

export async function releaseProactiveNotificationSendLease(
  harness: Harness,
  recKey: string,
  sendToken: string | undefined,
  ctx: Context = BACKGROUND_CONTEXT,
  now?: () => number,
): Promise<void> {
  if (!sendToken) return;
  await harness.commit(async (tx) => {
    const rec = (await tx.doc(ProactiveDeliveryDoc)).records?.[recKey] as LeasedProactiveDeliveryRecord | undefined;
    if (rec && rec.activeSendToken === sendToken && rec.notifiedAt === undefined) {
      const effNow = Math.max(now ? now() : 0, rec.updatedAt ?? 0, rec.createdAt ?? 0);
      clearProactiveSendLease(rec);
      if ((rec.deliveryStatus === "published" || Boolean(rec.publicationRef)) && rec.outcomeReason === "quiet_hours_deferred") {
        if (rec.publicationRef) rec.deliveryStatus = "published";
        rec.outcomeReason = "offline_deferred";
      }
      rec.updatedAt = effNow;
    }
  }, ctx);
}

export interface WakeWatchRuleAuthCheckOptions {
  topicId?: string;
  asstDoc?: Readonly<AssistantDurableState>;
  deliveryDoc?: Readonly<{ records?: Record<string, ProactiveDeliveryRecord> }>;
}

export function hasAuthorizedWakeWatchRule(
  cachedRules: readonly AssistantWatchRule[] | undefined,
  wakeData: unknown,
  nowMs: number,
  opts?: WakeWatchRuleAuthCheckOptions,
): boolean {
  const d = wakeData as {
    wakeId?: unknown;
    matchedRuleIds?: unknown;
    matchedRuleVersions?: unknown;
    healthWatchRuleIds?: unknown;
    triggerSourceApp?: unknown;
    privateContext?: unknown;
  } | undefined;
  if (!d || d.privateContext === true) return false;
  if (Array.isArray(d.healthWatchRuleIds) && d.healthWatchRuleIds.length > 0) return false;
  if (typeof d.triggerSourceApp === "string" && d.triggerSourceApp.trim()) {
    if (isHealthSourceId(d.triggerSourceApp)) return false;
    if (opts?.asstDoc && !isAssistantAppActive(opts.asstDoc, d.triggerSourceApp)) return false;
  }
  const rules = opts?.asstDoc?.watchRules ?? cachedRules;
  if (!rules?.length) return false;

  const targetTopic = opts?.topicId && opts.topicId.trim() ? opts.topicId.trim() : "root";
  let liveRec: ProactiveDeliveryRecord | undefined;
  if (typeof d.wakeId === "string" && d.wakeId && opts?.deliveryDoc?.records) {
    const candidates = Object.values(opts.deliveryDoc.records).filter(
      (r) => r.wakeId === d.wakeId && r.target === targetTopic,
    );
    if (candidates.length > 0) {
      liveRec = candidates
        .filter((r) => r.reviewOutcome !== "cancelled" && r.supersededAt === undefined && r.supersededByKey === undefined)
        .sort((a, b) => b.generation - a.generation)[0];
      if (!liveRec) return false;
    }
  }
  if (liveRec && (liveRec.privateContext === true || (liveRec.sourceApp && (isHealthSourceId(liveRec.sourceApp) || (opts?.asstDoc && !isAssistantAppActive(opts.asstDoc, liveRec.sourceApp)))))) {
    return false;
  }

  const rawIds = liveRec ? liveRec.ruleIds : d.matchedRuleIds;
  const rids = Array.isArray(rawIds) ? rawIds.filter((x): x is string => typeof x === "string" && x.length > 0) : [];
  if (!rids.length) return false;
  const ruleVersions: Readonly<Record<string, unknown>> | undefined = liveRec?.ruleVersions
    ?? (isRecord(d.matchedRuleVersions) ? d.matchedRuleVersions : undefined);

  return rids.some((ruleId) =>
    isLiveWatchRuleQuietExemptAuthorized(rules, {
      ruleId,
      topicId: targetTopic,
      now: nowMs,
      recordedVersion: ruleVersions?.[ruleId],
    }),
  );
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
  deferredForLiveDraft?: boolean;
  notificationId?: string;
  identity?: ProactiveNotificationIdentity;
  itemsChanged?: { revision: number; items: AssistantItemView[] };
}> {
  const hasLiveDraftInTx = async (tx: Tx, nowMs: number) => {
    const [deliv, liveBudget] = await Promise.all([tx.doc(ProactiveDeliveryDoc), tx.doc(BackstageBudgetDoc)]);
    const cur = deliv.records?.[p.recKey];
    return Boolean(cur && (hasActiveInFlightBackstageReview(liveBudget, cur, nowMs)
      || hasPersistedBackstageReviewDecision(liveBudget, cur) || hasPersistedDeferredBackstageDraft(cur)));
  };
  const isLivePublished = (r: ProactiveDeliveryRecord | undefined): r is ProactiveDeliveryRecord => Boolean(
    r && (r.deliveryStatus === "published" || Boolean(r.publicationRef)) && r.reviewOutcome !== "cancelled"
    && r.supersededAt === undefined && r.supersededByKey === undefined && r.title !== "[已删除]" && r.compensatedAt === undefined,
  );
  const preRec = (await harness.snapshot(ProactiveDeliveryDoc, ctx))?.records?.[p.recKey];
  if (preRec && (preRec.deliveryStatus === "published" || Boolean(preRec.publicationRef)) && preRec.compensatedAt === undefined) {
    if (!isLivePublished(preRec) || !preRec.notificationPending || preRec.notifiedAt !== undefined) {
      if (preRec.reviewOutcome === "cancelled") await harness.commit((tx) => settleEventReceipts(tx, p.receiptKeys ?? preRec.receiptKeys, p.now(), p.ruleIds, p.wakeId), ctx);
      return { shouldNotify: false };
    }
    return harness.commit(async (tx) => {
      const cur = (await tx.doc(ProactiveDeliveryDoc)).records?.[p.recKey];
      if (!isLivePublished(cur) || !cur.notificationPending || cur.notifiedAt !== undefined) {
        if (cur?.reviewOutcome === "cancelled") await settleEventReceipts(tx, p.receiptKeys ?? cur.receiptKeys, p.now(), p.ruleIds, p.wakeId);
        return { shouldNotify: false };
      }
      const obligationId = resolveDeliveryObligationId(cur), defId = `asst-pub:${obligationId}:${cur.generation}`;
      const notificationId = cur.notificationId && !cur.notificationId.startsWith(`asst-pub:${obligationId}:`) ? cur.notificationId : defId;
      if (cur.notificationId !== notificationId) cur.notificationId = notificationId;
      return { shouldNotify: true, notificationId, identity: { obligationId, generation: cur.generation, notificationId } };
    }, ctx);
  }
  if (p.track !== "requested") {
    return harness.commit(async (tx) => {
      const ts = p.now();
      if (await hasLiveDraftInTx(tx, ts)) return { shouldNotify: false, deferredForLiveDraft: true };
      await settleProactiveDeliveryInTx(tx, p.recKey, {
        reviewOutcome: p.reviewOutcome, disposition: "deliver", deliveryStatus: p.reviewOutcome,
        outcomeReason: p.reason, notificationPending: false, wakeEntryId: p.wakeEntryId, now: ts,
      });
      await settleEventReceipts(tx, p.receiptKeys, ts, p.ruleIds, p.wakeId);
      return { shouldNotify: false };
    }, ctx);
  }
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
      return harness.commit(async (tx) => {
        const ts = p.now();
        if (await hasLiveDraftInTx(tx, ts)) return { shouldNotify: false, deferredForLiveDraft: true };
        const cur = (await tx.doc(ProactiveDeliveryDoc)).records?.[p.recKey];
        if (cur) { cur.title = "[已删除]"; cur.summary = ""; }
        await settleProactiveDeliveryInTx(tx, p.recKey, {
          reviewOutcome: "cancelled", disposition: "record", deliveryStatus: "none",
          outcomeReason: "source_event_deleted", notificationPending: false, wakeEntryId: p.wakeEntryId, now: ts,
        });
        await settleEventReceipts(tx, p.receiptKeys ?? cur?.receiptKeys, ts, p.ruleIds, p.wakeId);
        return { shouldNotify: false };
      }, ctx);
    }
  }
  if (p.allowCompensation && !(await p.allowCompensation().catch(() => false))) {
    return harness.commit(async (tx) => {
      const ts = p.now();
      if (await hasLiveDraftInTx(tx, ts)) return { shouldNotify: false, deferredForLiveDraft: true };
      await settleProactiveDeliveryInTx(tx, p.recKey, {
        reviewOutcome: "cancelled", disposition: "record", deliveryStatus: "none",
        outcomeReason: "compensation_revoked", notificationPending: false, wakeEntryId: p.wakeEntryId, now: ts,
      });
      await settleEventReceipts(tx, p.receiptKeys, ts, p.ruleIds, p.wakeId);
      return { shouldNotify: false };
    }, ctx);
  }
  return harness.commit(async (tx) => {
    const [doc, state, deliveryDoc, liveBudget] = await Promise.all([
      tx.doc(AssistantDoc), tx.doc(KuloStateDoc), tx.doc(ProactiveDeliveryDoc), tx.doc(BackstageBudgetDoc),
    ]);
    ensureAssistantState(doc);
    const rawTs = p.now(), curRec = deliveryDoc.records?.[p.recKey];
    const ts = curRec ? Math.max(rawTs, curRec.updatedAt ?? 0, curRec.createdAt ?? 0) : rawTs;
    if (!curRec || curRec.reviewOutcome === "cancelled" || curRec.supersededAt !== undefined || curRec.supersededByKey !== undefined
        || curRec.title === "[已删除]" || (curRec.deliveryStatus === "published" && !curRec.notificationPending)) {
      if (curRec?.reviewOutcome === "cancelled") await settleEventReceipts(tx, p.receiptKeys ?? curRec.receiptKeys, ts, p.ruleIds, p.wakeId);
      return { shouldNotify: false };
    }
    if (hasActiveInFlightBackstageReview(liveBudget, curRec, rawTs)
        || hasPersistedBackstageReviewDecision(liveBudget, curRec)
        || hasPersistedDeferredBackstageDraft(curRec)) {
      return { shouldNotify: false, deferredForLiveDraft: true };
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
    if (curRec.notifiedAt !== undefined) {
      await settleProactiveDeliveryInTx(tx, p.recKey, {
        reviewOutcome: p.reviewOutcome, disposition: "deliver", deliveryStatus: "published",
        outcomeReason: p.reason, compensatedAt: curRec.compensatedAt ?? ts,
        notificationPending: false, notificationId, notifiedAt: curRec.notifiedAt, wakeEntryId: p.wakeEntryId, now: ts,
      });
      await settleEventReceipts(tx, p.receiptKeys, ts, curRec.ruleIds.length ? curRec.ruleIds : p.ruleIds, p.wakeId);
      return { shouldNotify: false, notificationId, identity, itemsChanged };
    }
    if (curRec.deliveryStatus === "published" && curRec.notificationPending === true) {
      curRec.notificationId = notificationId;
      curRec.updatedAt = Math.max(curRec.updatedAt, ts);
    } else {
      await settleProactiveDeliveryInTx(tx, p.recKey, {
        reviewOutcome: p.reviewOutcome, disposition: "deliver", deliveryStatus: "owed",
        outcomeReason: p.reason, compensatedAt: curRec.compensatedAt ?? ts,
        notificationPending: true, notificationId, wakeEntryId: p.wakeEntryId, now: ts,
      });
    }
    await settleEventReceipts(tx, p.receiptKeys, ts, curRec.ruleIds.length ? curRec.ruleIds : p.ruleIds, p.wakeId);
    return { shouldNotify: true, notificationId, identity, itemsChanged };
  }, ctx);
}
