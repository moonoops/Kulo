import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import {
  AssistantEntry, CompactionEntry, defineDoc, defineExtension, GenerationTask, hook,
  type ConversationId, type EntryId, type EntryRecord, type Harness,
  type JsonObject, type TaskId, type Tx,
} from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { computeWatchRuleVersion, isHealthAppId } from "./assistant-matter.js";
import { isNonToolCallAssistantEntry } from "./assistant-proactive-guard.js";
import { AssistantDoc, isAssistantAppActive, type AssistantDurableState } from "./assistant-state.js";
import { getObservedConnectorEpoch } from "./connector-epochs.js";
import { marksPrivateHealthTurn, privateEntryIds } from "./builtin-memory-entries.js";
import { projectScope } from "./chat-project-scope.js";
import { KuloHttpError } from "./core/errors.js";
import { asRecord, compact, isRecord } from "./core/validation.js";
import { DeliveryReceiptDoc } from "./delivery-receipts.js";
import { entryProjectScope } from "./main-brain-relay.js";
import { memoryScopedHistory, nativeMemoryScope } from "./native-memory-scope.js";
import { findMatchingForgottenTerm } from "./personality.js";
import { forgottenForScope, PersonalityDoc, type PersonalityState } from "./personality-doc.js";
import {
  assertAttachNextSessionMapping, bindProactiveRequestIdToGeneration, classifyWakeAssistantEntry,
  collectPriorGenerationClaims, computeAttachNextReceiverAuthEpoch, extractPublicationPlainText,
  findSafeTurnUserInsertionIndex, formatShortUtcHm, hasPriorProactiveDeliveryLineage,
  inspectWakeTurnOutcome as inspectWakeTurnOutcomeCore,
  matchesRemovedAttachEventId, proactiveDeliveryKey, publicationRef, resolveDeliveryObligationId,
  resolveValidAttachNextTopic, summarizeContentPublicationData, verifyAttributedPublicationPayload,
  verifyWakeTurnToolCallAttributionInTx, wakeConsumptionRef,
  type PriorDeliveryLineageRecord, type WakeTurnInspectableRecord, type WakeTurnInspection,
} from "./proactive-delivery-verify.js";
import { KuloProjectsDoc } from "./projects.js";
import { isNaturalForegroundUserTurnEntries } from "./schedule-authority.js";
import { KuloSettingsDoc } from "./settings.js";
import { isActiveSettingsConversation, SettingsAssistantDoc } from "./settings-doc.js";
import { CoordinatorEventEntry, isOrchestratorConversation, KuloStateDoc, type KuloDurableState } from "./state.js";
import { BuiltinMemoryDoc } from "./summary-source-doc.js";
import { ContentPublicationEntry } from "./ui-cards.js";
import { ensureWorkContinuityState, isCommitmentOwed, WorkContinuityDoc } from "./work-continuity-doc.js";
import { withoutRevokedEntries } from "./workspace-memory-replay.js";

// --- Three Independent Dimensions (Stage 1 P0-C / §4.2) ---

export type BackstageReviewOutcome =
  | "pending" | "needs_evidence" | "silent_decided" | "prepared"
  | "publish_requested" | "blocked" | "failed" | "cancelled" | "uncertain";
export type HandoffDisposition = "record" | "attach_next" | "wake_owner" | "deliver";
export type ProactiveDeliveryStatus = "none" | "owed" | "deferred" | "published" | "failed" | "uncertain";
export type ProactiveDeliveryTrack = "requested" | "unrequested";

export interface ProactiveDeliveryRecord {
  key: string; wakeId: string; target: string; conversationId: number; generation: number;
  hadPriorDelivery?: boolean; obligationId?: string; supersededAt?: number; supersededByKey?: string;
  track: ProactiveDeliveryTrack; situationId: string; situationKey: string;
  sourceApp: string; sourceLabel: string; title: string; summary: string;
  isCritical?: boolean; privateContext?: boolean; skipAssistantCard?: boolean; preExistingOwed?: boolean;
  ruleIds: string[]; ruleVersions?: Record<string, string>; authEpoch?: string;
  sourceEventIds?: string[]; sourceEventVersions?: Record<string, string>; sourceEpochs?: Record<string, string>;
  receiptKeys?: string[]; submissionId?: number; wakeEntryId?: number; baselineEntryId?: number;
  requestId: string; contextOnly?: boolean;
  reviewOutcome: BackstageReviewOutcome; disposition: HandoffDisposition; deliveryStatus: ProactiveDeliveryStatus;
  outcomeReason?: string; whyEvidence?: string; publicationRef?: string; compensatedAt?: number;
  deferredDraftText?: string; deferredDisposition?: "deliver" | "attach_next"; deferredReviewOutcome?: "publish_requested" | "prepared";
  deferredWhyEvidence?: string; deferredWhyDelivery?: string;
  deferredUsedEvidenceSources?: Array<{ sourceApp: string; authEpoch: string; observedEpoch: string }>;
  deferredSupplementaryEventIds?: string[];
  wakeSettledAt?: number; matterObligationPreserved?: boolean;
  notificationPending?: boolean; notificationId?: string; notifiedAt?: number;
  activeSendToken?: string; sendingLeaseUntil?: number; createdAt: number; updatedAt: number;
}

export interface PrivateAttachNextItem {
  id: string; revision?: number; conversationId: number; topicId: string; summary: string;
  why?: string; projectScope?: string | null; receiverAuthEpoch?: string;
  deliveryRecordKey?: string; sourceApp?: string; sourceEventIds?: string[]; supplementaryEventIds?: string[];
  sourceEpochs?: Record<string, string>; situationId?: string; authEpoch?: string;
  createdAt: number;
}

export interface PrivateAttachLiveAuthContext {
  assistantDoc?: Readonly<AssistantDurableState>; personalityDoc?: Readonly<PersonalityState>; projectId?: string | null;
  observedConnectorEpoch?: (sourceApp: string) => string | number | undefined;
}
export interface ConfirmProactiveNotificationOptions {
  expectedSendToken?: string; expectedGeneration?: number; expectedNotificationId?: string; expectedObligationId?: string;
}

export interface PrivateAttachConsumeToken {
  id: string; revision: number; projectScope: string | null; receiverAuthEpoch?: string;
}

export interface ProactiveDeliveryDurableState {
  records: Record<string, ProactiveDeliveryRecord>; attachNext: Record<string, PrivateAttachNextItem[]>;
  attachSeq?: number; generations?: Record<string, number>; priorObligationHighwater?: Record<string, number>;
  outOfOrderSyncedInputs?: Record<string, number[]>; claimedPublications?: Record<string, string>;
}

export {
  bindProactiveRequestIdToGeneration, computeAttachNextReceiverAuthEpoch, extractPublicationPlainText,
  findSafeTurnUserInsertionIndex, proactiveDeliveryKey, publicationRef, resolveDeliveryObligationId,
  summarizeContentPublicationData, wakeConsumptionRef, type WakeTurnInspectableRecord, type WakeTurnInspection,
};

export const inspectWakeTurnOutcome = (
  harness: Harness, rec: WakeTurnInspectableRecord,
  opts: { timedOut?: boolean; allowInFlight?: boolean; isContextOnlyInFlight?: () => boolean } = {}, ctx: Context = BG,
): Promise<WakeTurnInspection> =>
  inspectWakeTurnOutcomeCore(harness, rec, {
    ...opts, readPriorRecords: async () => (await harness.snapshot(ProactiveDeliveryDoc, ctx))?.records,
    readPriorObligationHighwater: async () => (await harness.snapshot(ProactiveDeliveryDoc, ctx))?.priorObligationHighwater,
  }, ctx);

const MAX_RECORDS = 160, MAX_ATTACH_PER_CONV = 8, MAX_TOTAL_PUB_CHARS = 3_200, MAX_INJECTED_PUBS = 4, MAX_GENERATION_KEYS = 320, MAX_PRIOR_OBLIGATION_KEYS = 512;

export const ProactiveDeliveryDoc = defineDoc<ProactiveDeliveryDurableState & JsonObject>({
  kind: "kulo.proactive_delivery", version: 1, scope: "session",
  initial: () => ({ records: {}, attachNext: {} }) as unknown as ProactiveDeliveryDurableState & JsonObject,
  checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 16,
});

export function ensureProactiveDeliveryState(doc: ProactiveDeliveryDurableState): void {
  if (!isRecord(doc.records)) doc.records = {};
  if (!isRecord(doc.attachNext)) doc.attachNext = {};
  if (doc.generations !== undefined && !Array.isArray(doc.generations) && !isRecord(doc.generations)) delete doc.generations;
  if (doc.generations !== undefined && !isRecord(doc.generations)) delete doc.generations;
  if (doc.priorObligationHighwater !== undefined && !isRecord(doc.priorObligationHighwater)) delete doc.priorObligationHighwater;
  if (doc.outOfOrderSyncedInputs !== undefined && !isRecord(doc.outOfOrderSyncedInputs)) delete doc.outOfOrderSyncedInputs;
  if (doc.claimedPublications !== undefined && !isRecord(doc.claimedPublications)) delete doc.claimedPublications;
}

export function computeProactiveAuthEpoch(
  doc: Readonly<AssistantDurableState> | undefined, state: Readonly<KuloDurableState> | undefined, target: string, sourceApp: string,
): string {
  const rawApp = sourceApp.trim(), normApp = rawApp.toLowerCase();
  const convId = state?.topics?.[target]?.conversationId ?? 0, provEpoch = doc?.providerEpochs?.[rawApp] ?? 0;
  const healthEpoch = isHealthAppId(rawApp) ? (doc?.appleHealthExt?.consentRevision ?? 0) : 0;
  if (normApp === "lark" || normApp.startsWith("lark:")) {
    const larkEpoch = doc?.providerEpochs?.["lark"] ?? 0, enabled = doc?.lark?.enabled ? 1 : 0;
    const muted = Boolean(doc?.mutedApps?.includes(rawApp) || doc?.mutedApps?.includes("lark")) ? 1 : 0;
    const profiles = doc?.lark?.enabled
      ? (doc.lark.selectedProfiles?.length ? [...new Set(doc.lark.selectedProfiles.map((p) => p.trim()).filter(Boolean))].sort().join(",") : "*")
      : "off";
    return `${target}:${convId}:p${provEpoch}:lp${larkEpoch}:le${enabled}:m${muted}:sp[${profiles}]:h${healthEpoch}`;
  }
  return `${target}:${convId}:p${provEpoch}:h${healthEpoch}`;
}

export async function allocateProactiveGenerationInTx(tx: Tx, wakeId: string, target: string): Promise<number> {
  const doc = await tx.doc(ProactiveDeliveryDoc);
  ensureProactiveDeliveryState(doc);
  doc.generations ??= {};
  const gk = `${wakeId}:${target}`;
  const next = Math.max(0, doc.generations[gk] ?? 0) + 1;
  doc.generations[gk] = next;
  const keys = Object.keys(doc.generations);
  if (keys.length > MAX_GENERATION_KEYS) {
    for (const k of keys.slice(0, keys.length - MAX_GENERATION_KEYS)) delete doc.generations[k];
  }
  return next;
}

export const classifyProactiveTrack = (opts: { matchedRuleCount: number; isCritical?: boolean; requested?: boolean }): ProactiveDeliveryTrack =>
  opts.matchedRuleCount > 0 || opts.isCritical === true || opts.requested === true ? "requested" : "unrequested";

export function isRecoverableProactiveDelivery(r: Readonly<ProactiveDeliveryRecord>): boolean {
  if (r.reviewOutcome === "cancelled" || r.supersededAt !== undefined || r.supersededByKey !== undefined) return false;
  if (r.notificationPending && r.notifiedAt === undefined) return true;
  if (r.reviewOutcome === "pending" || r.reviewOutcome === "needs_evidence") return true;
  if (r.reviewOutcome === "publish_requested" && r.deliveryStatus === "owed" && r.compensatedAt === undefined) return true;
  return (r.reviewOutcome === "failed" || r.reviewOutcome === "uncertain")
    && r.track === "requested" && r.deliveryStatus === "owed" && r.compensatedAt === undefined;
}

const isProtectedProactiveObligation = (r: Readonly<ProactiveDeliveryRecord>): boolean =>
  r.reviewOutcome !== "cancelled" && r.supersededAt === undefined && r.supersededByKey === undefined
  && (isRecoverableProactiveDelivery(r) || r.deliveryStatus === "owed" || r.deliveryStatus === "deferred");

function pruneDeliveryRecords(doc: ProactiveDeliveryDurableState): void {
  const all = Object.values(doc.records);
  if (all.length > MAX_RECORDS) {
    const refAttach = new Set(Object.values(doc.attachNext).flatMap((xs) => (Array.isArray(xs) ? xs : [])).map((it) => it.deliveryRecordKey).filter((k): k is string => Boolean(k)));
    const unstampedSucc = (r: Readonly<ProactiveDeliveryRecord>) => Boolean(r.supersededByKey && doc.records[r.supersededByKey] && isProtectedProactiveObligation(doc.records[r.supersededByKey]!) && doc.records[r.supersededByKey]!.hadPriorDelivery !== true);
    all.filter((r) => !isProtectedProactiveObligation(r) && !refAttach.has(r.key) && !unstampedSucc(r))
      .sort((a, b) => a.updatedAt - b.updatedAt).slice(0, all.length - MAX_RECORDS).forEach((r) => delete doc.records[r.key]);
  }
  const oblMap = doc.priorObligationHighwater, oblKeys = oblMap ? Object.keys(oblMap) : [];
  if (oblMap && oblKeys.length > MAX_PRIOR_OBLIGATION_KEYS) {
    const openObls = new Set(Object.values(doc.records).filter(isProtectedProactiveObligation).map(resolveDeliveryObligationId));
    for (const k of oblKeys) { if (Object.keys(oblMap).length <= MAX_PRIOR_OBLIGATION_KEYS) break; if (!openObls.has(k)) delete oblMap[k]; }
  }
}

export async function admitProactiveDeliveryInTx(
  tx: Tx,
  input: Omit<ProactiveDeliveryRecord, "key" | "reviewOutcome" | "disposition" | "deliveryStatus"> & {
    reviewOutcome?: BackstageReviewOutcome; disposition?: HandoffDisposition; deliveryStatus?: ProactiveDeliveryStatus;
  },
): Promise<ProactiveDeliveryRecord> {
  const [doc, asstDoc, stateDoc] = await Promise.all([tx.doc(ProactiveDeliveryDoc), tx.doc(AssistantDoc), tx.doc(KuloStateDoc)]);
  ensureProactiveDeliveryState(doc);
  const cleanEventIds = input.sourceEventIds?.filter((id): id is string => typeof id === "string" && id.length > 0);
  const obligationId = resolveDeliveryObligationId({ obligationId: input.obligationId, target: input.target, wakeId: input.wakeId, sourceEventIds: cleanEventIds });
  let ruleVersions = input.ruleVersions;
  if (!ruleVersions && input.ruleIds.length) {
    const snap = Object.fromEntries(input.ruleIds.flatMap((id) => {
      const r = asstDoc.watchRules?.find((x) => x.id === id);
      return r ? [[id, computeWatchRuleVersion(r)]] : [];
    }));
    if (Object.keys(snap).length) ruleVersions = snap;
  }
  const mergeRulesInto = (ex: ProactiveDeliveryRecord): ProactiveDeliveryRecord => {
    if (input.ruleIds.length) ex.ruleIds = [...new Set([...ex.ruleIds, ...input.ruleIds])];
    if (ruleVersions) ex.ruleVersions = { ...(ex.ruleVersions ?? {}), ...ruleVersions };
    if (input.receiptKeys?.length) ex.receiptKeys = [...new Set([...(ex.receiptKeys ?? []), ...input.receiptKeys])];
    if (input.isCritical) ex.isCritical = true;
    if (input.preExistingOwed) ex.preExistingOwed = true;
    if (input.track === "requested") ex.track = "requested";
    return ex;
  };
  const key = proactiveDeliveryKey(input.wakeId, input.target, input.generation);
  if (doc.records[key]) return mergeRulesInto(doc.records[key]!);
  if (cleanEventIds?.length) {
    const dup = Object.values(doc.records).find((r) =>
      r.target === input.target && r.reviewOutcome !== "cancelled" && r.supersededAt === undefined && r.supersededByKey === undefined
      && resolveDeliveryObligationId(r) === obligationId
      && r.reviewOutcome !== "failed" && r.reviewOutcome !== "uncertain" && (input.wakeId !== r.wakeId || input.generation <= r.generation));
    if (dup) return mergeRulesInto(dup);
  }
  doc.generations ??= {};
  const gk = `${input.wakeId}:${input.target}`;
  doc.generations[gk] = Math.max(doc.generations[gk] ?? 0, input.generation);
  const cleanMap = (m?: Record<string, string>) => {
    const out = m ? Object.fromEntries(Object.entries(m).filter((e): e is [string, string] => typeof e[1] === "string" && e[1].length > 0)) : undefined;
    return out && Object.keys(out).length ? out : undefined;
  };
  const supersededRecords = Object.values(doc.records)
    .filter((p) => p.key !== key && p.supersededAt === undefined && p.supersededByKey === undefined && resolveDeliveryObligationId(p) === obligationId
      && (p.generation < input.generation || p.reviewOutcome === "failed" || p.reviewOutcome === "uncertain" || (p.wakeId !== input.wakeId && p.reviewOutcome === "blocked")));
  const supersededKeys = new Set(supersededRecords.map((p) => p.key));
  let curLatestEid: number | undefined;
  if (typeof tx.latestEntryId === "function" && input.conversationId > 0) {
    try { curLatestEid = Number((await tx.latestEntryId(input.conversationId as ConversationId)) ?? 0); } catch { curLatestEid = undefined; }
  }
  const alreadyVerifiedInline = input.deliveryStatus === "published" && Boolean(input.publicationRef);
  const baseEids = (alreadyVerifiedInline ? [input.baselineEntryId] : [input.baselineEntryId, curLatestEid])
    .filter((v): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0);
  const baselineEntryId = baseEids.length ? Math.max(...baseEids) : curLatestEid;
  const authEpoch = input.authEpoch ?? computeProactiveAuthEpoch(asstDoc, stateDoc, input.target, input.sourceApp);
  const existingValues = Object.values(doc.records), prevOblHigh = doc.priorObligationHighwater?.[obligationId] ?? 0;
  const hasPriorLineage = hasPriorProactiveDeliveryLineage(existingValues as PriorDeliveryLineageRecord[], {
    key, wakeId: input.wakeId, target: input.target, generation: input.generation, obligationId,
    hadPriorDelivery: input.hadPriorDelivery, prevObligationHighwater: prevOblHigh, hasSuperseded: supersededKeys.size > 0,
    situationId: input.situationId, situationKey: input.situationKey, sourceEventIds: cleanEventIds, receiptKeys: input.receiptKeys,
  });
  (doc.priorObligationHighwater ??= {})[obligationId] = hasPriorLineage ? Math.max(2, prevOblHigh + 1) : Math.max(1, prevOblHigh || 1);
  const requestId = bindProactiveRequestIdToGeneration(input.requestId, input.wakeId, input.target, input.generation, existingValues, key);
  const priorSubClaimed = input.submissionId !== undefined && existingValues.some((o) => o.key !== key && o.conversationId === input.conversationId && o.submissionId === input.submissionId);
  const priorWakeClaimed = input.wakeEntryId !== undefined && (
    existingValues.some((o) => o.key !== key && o.conversationId === input.conversationId && o.wakeEntryId === input.wakeEntryId)
    || ((input.generation > 1 || hasPriorLineage) && baselineEntryId !== undefined && input.wakeEntryId <= baselineEntryId)
  );
  const record: ProactiveDeliveryRecord = compact({
    ...input, key, obligationId, ruleVersions, authEpoch, requestId,
    hadPriorDelivery: hasPriorLineage ? true : undefined,
    submissionId: priorSubClaimed ? undefined : input.submissionId,
    wakeEntryId: priorWakeClaimed ? undefined : input.wakeEntryId,
    baselineEntryId,
    sourceEventIds: cleanEventIds?.length ? cleanEventIds : undefined,
    sourceEventVersions: cleanMap(input.sourceEventVersions), sourceEpochs: cleanMap(input.sourceEpochs),
    reviewOutcome: input.reviewOutcome ?? "pending", disposition: input.disposition ?? "deliver",
    deliveryStatus: input.deliveryStatus ?? (input.track === "requested" ? "owed" : "none"),
  });
  doc.records[key] = record;
  if (record.deliveryStatus === "published" && record.publicationRef) {
    (doc.claimedPublications ??= {})[record.publicationRef] = obligationId;
  }
  if (supersededKeys.size > 0) {
    const continuityDoc = await tx.doc(WorkContinuityDoc);
    ensureWorkContinuityState(continuityDoc);
    let dirty = false;
    for (const c of Object.values(continuityDoc.commitments)) {
      if (!isCommitmentOwed(c) || !c.deliveryRecordKey || !supersededKeys.has(c.deliveryRecordKey)) continue;
      c.deliveryRecordKey = key; c.updatedAt = Math.max(c.updatedAt, record.updatedAt); dirty = true;
    }
    if (dirty) continuityDoc.revision++;
    for (const prevKey of supersededKeys) {
      const prev = doc.records[prevKey];
      if (!prev) continue;
      Object.assign(prev, {
        supersededAt: record.createdAt, supersededByKey: key, reviewOutcome: "cancelled" as const,
        deliveryStatus: "none" as const, outcomeReason: "superseded_by_next_generation", updatedAt: Math.max(prev.updatedAt, record.updatedAt),
      });
      delete prev.notificationPending; delete prev.preExistingOwed;
    }
  }
  pruneDeliveryRecords(doc);
  return record;
}

export async function verifyRealPublicationOrReceiptInTx(
  tx: Pick<Tx, "doc" | "entry"> & Partial<Pick<Tx, "scanEntries" | "submissionByRequest">>,
  opts: {
    conversationId: number; targetTopicId?: string; publicationRef?: string;
    deliveryRecord?: Readonly<ProactiveDeliveryRecord>; deliveryKey?: string; obligationId?: string;
    wakeId?: string; requestId?: string; commitmentId?: string; minCreatedAt?: number; baselineEntryId?: number; claim?: boolean;
    outcomeReason?: string; wakeEntryId?: number; notifiedAt?: number; generation?: number;
    skipHistoricalScan?: boolean; verifiedDeliveryKey?: string;
  },
): Promise<boolean> {
  const [stateDoc, deliveryDoc, continuityDoc] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(ProactiveDeliveryDoc), tx.doc(WorkContinuityDoc)]);
  ensureProactiveDeliveryState(deliveryDoc); ensureWorkContinuityState(continuityDoc);
  const rec = opts.deliveryRecord ?? (opts.deliveryKey ? deliveryDoc.records[opts.deliveryKey] : undefined);
  if (rec && (rec.reviewOutcome === "cancelled" || rec.supersededAt !== undefined || rec.supersededByKey !== undefined || rec.conversationId !== opts.conversationId)) return false;
  const expTopicId = opts.targetTopicId ?? rec?.target;
  if (expTopicId && stateDoc.topics && Object.keys(stateDoc.topics).length > 0) {
    const tp = stateDoc.topics[expTopicId];
    if (!tp || tp.deletedAt !== undefined || tp.archived || tp.archivedFromRoot || Number(tp.conversationId) !== opts.conversationId) return false;
  }
  const expKey = opts.deliveryKey ?? rec?.key, expWake = opts.wakeId ?? rec?.wakeId, expReq = opts.requestId ?? rec?.requestId;
  const expObl = opts.obligationId ?? (rec ? resolveDeliveryObligationId(rec) : (expTopicId && expWake ? `obl:wake:${expTopicId}:${expWake}` : undefined));
  if (opts.commitmentId) {
    const explicitCommit = continuityDoc.commitments[opts.commitmentId];
    if (!explicitCommit) return false;
    if (explicitCommit.deliveryRecordKey && expKey && explicitCommit.deliveryRecordKey !== expKey) {
      const cRec = deliveryDoc.records[explicitCommit.deliveryRecordKey];
      const eRec = deliveryDoc.records[expKey], eObl = eRec ? resolveDeliveryObligationId(eRec) : expObl;
      if (!cRec || !eObl || resolveDeliveryObligationId(cRec) !== eObl) {
        throw new KuloHttpError(409, "conflicting_obligation_selector", "承诺已绑定的交付记录与传入的 deliveryKey 属于不同义务。");
      }
    } else if (!explicitCommit.deliveryRecordKey && expKey) {
      const takenByOther = Object.values(continuityDoc.commitments).some((other) =>
        other.id !== explicitCommit.id && other.status !== "cancelled" && other.deliveryRecordKey === expKey);
      if (takenByOther) {
        throw new KuloHttpError(409, "conflicting_obligation_selector", "传入的 deliveryKey 已归属其他承诺义务，严禁跨承诺复用凭据。");
      }
    }
  }
  const linked = opts.commitmentId
    ? (continuityDoc.commitments[opts.commitmentId] ? [continuityDoc.commitments[opts.commitmentId]!] : [])
    : Object.values(continuityDoc.commitments).filter((c) => expKey !== undefined && c.deliveryRecordKey === expKey);
  const floorCands = [opts.minCreatedAt, rec?.createdAt, ...linked.map((c) => c.recordedAt)].filter((v): v is number => typeof v === "number" && v > 0);
  const baseCands = [opts.baselineEntryId, rec?.baselineEntryId, ...linked.map((c) => c.baselineEntryId)].filter((v): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0);
  const effFloorAt = floorCands.length ? Math.max(...floorCands) : 0, effBaselineEid = baseCands.length ? Math.max(...baseCands) : undefined;
  const ownerIdentity = expObl ?? expKey ?? (opts.commitmentId ? `commit:${opts.commitmentId}` : undefined), ref = opts.publicationRef?.trim();
  if (ref) {
    const m = /^pub:([1-9]\d*):([1-9]\d*)$/.exec(ref), cid = m ? Number(m[1]) : NaN, eid = m ? Number(m[2]) : NaN;
    if (cid !== opts.conversationId || !Number.isSafeInteger(eid) || eid <= 0) return false;
    const parsedGen = expKey && expKey.includes(":") ? Number(expKey.split(":").at(-1)) : undefined;
    const curGen = opts.generation ?? rec?.generation ?? (Number.isSafeInteger(parsedGen) && (parsedGen ?? 0) > 0 ? parsedGen : undefined);
    const priorClaims = collectPriorGenerationClaims(Object.values(deliveryDoc.records) as PriorDeliveryLineageRecord[], {
      key: expKey, conversationId: opts.conversationId, wakeId: expWake, target: expTopicId, obligationId: expObl,
      situationId: rec?.situationId, sourceEventIds: rec?.sourceEventIds, receiptKeys: rec?.receiptKeys,
      generation: curGen, hadPriorDelivery: Boolean(rec?.hadPriorDelivery || (expObl && (deliveryDoc.priorObligationHighwater?.[expObl] ?? 0) > 1)),
      createdAt: rec?.createdAt ?? opts.minCreatedAt,
    });
    if (priorClaims.claimedPubRefs.has(ref) || (effBaselineEid !== undefined && eid <= effBaselineEid)) return false;
    const claimedBy = deliveryDoc.claimedPublications?.[ref];
    if ((claimedBy && ownerIdentity && claimedBy !== ownerIdentity)
        || Object.values(deliveryDoc.records).some((o) => o.publicationRef === ref && o.deliveryStatus === "published" && o.key !== expKey)
        || (opts.commitmentId !== undefined && Object.values(continuityDoc.commitments).some((o) =>
          o.id !== opts.commitmentId && o.status === "fulfilled" && o.deliveryRecordKey && deliveryDoc.records[o.deliveryRecordKey]?.publicationRef === ref))) {
      return false;
    }
    const entry = await tx.entry(eid as EntryId);
    if (!entry || Number(entry.conversationId) !== opts.conversationId) return false;
    const ownReqValid = Boolean(expReq && !priorClaims.claimedRequestIds.has(expReq));
    const allowSharedObligationFallback = !priorClaims.hasPriorGeneration && (curGen ?? 1) <= 1;
    const claimPub = () => { if (opts.claim && ownerIdentity) (deliveryDoc.claimedPublications ??= {})[ref] = ownerIdentity; return true; };

    if (ContentPublicationEntry.is(entry)) {
      if (!summarizeContentPublicationData(entry.data, { conversationId: opts.conversationId, entryId: eid })) return false;
      const eMeta = asRecord(entry.data), eSrc = asRecord(eMeta?.source), pRaw = eMeta?.proactiveRef ?? eSrc?.proactiveRef;
      const pRec = isRecord(pRaw) ? pRaw : undefined;
      const sField = (a: unknown, b?: unknown, c?: unknown) => [a, b, c].find((v): v is string => typeof v === "string" && v.trim().length > 0)?.trim();
      const pubKey = sField(eMeta?.deliveryKey, eSrc?.deliveryKey, pRec?.deliveryKey) ?? opts.verifiedDeliveryKey?.trim();
      const pubWakeReq = sField(eMeta?.wakeRequestId, eSrc?.wakeRequestId, pRec?.wakeRequestId), pubReq = sField(eMeta?.requestId, eSrc?.requestId, pRec?.requestId);
      const effPubData = opts.verifiedDeliveryKey && !sField(eMeta?.deliveryKey, eSrc?.deliveryKey, pRec?.deliveryKey)
        ? ({ ...entry.data, deliveryKey: opts.verifiedDeliveryKey } as unknown as Readonly<typeof entry.data>)
        : entry.data;
      const directGenVerified = Boolean((expKey && pubKey === expKey) || (ownReqValid && (pubWakeReq === expReq || pubReq === expReq)));
      const hasToolCallRef = Boolean(entry.data.source?.conversationId === opts.conversationId && entry.data.source.callId);
      if (directGenVerified || opts.skipHistoricalScan || (!allowSharedObligationFallback && !hasToolCallRef)) {
        if (opts.wakeEntryId !== undefined && priorClaims.claimedWakeEntryIds.has(opts.wakeEntryId)) return false;
        const fastWakeEid = opts.wakeEntryId ?? (rec?.wakeEntryId !== undefined && !priorClaims.claimedWakeEntryIds.has(rec.wakeEntryId) ? rec.wakeEntryId : undefined);
        if (fastWakeEid !== undefined && eid <= fastWakeEid) return false;
        return verifyAttributedPublicationPayload({
          data: effPubData, conversationId: opts.conversationId, entryId: eid, wakeEntryId: fastWakeEid, baselineEntryId: effBaselineEid,
          expKey, expObl, expWake, expReq: ownReqValid ? expReq : undefined, commitmentId: opts.commitmentId,
          linkedCommitmentIds: linked.map((c) => c.id), verifiedWakeToolCall: false, floorAt: effFloorAt,
          allowSharedObligationFallback, excludedRequestIds: priorClaims.claimedRequestIds, excludedWakeIds: priorClaims.claimedWakeIds,
        }) ? claimPub() : false;
      }
    } else if (opts.skipHistoricalScan) return false;

    const isPostWriteReadErr = (e: unknown) => e instanceof Error && e.message.includes("cannot read tables after the first table write");
    if (typeof tx.submissionByRequest === "function") {
      try {
        for (const pRec of priorClaims.priorLineageRecords) {
          if (!pRec.requestId) continue;
          const pSub = await tx.submissionByRequest(opts.conversationId as ConversationId, pRec.requestId);
          if (pSub?.entry != null) priorClaims.claimedWakeEntryIds.add(Number(pSub.entry));
          if (pSub && "answer" in pSub && pSub.answer != null) priorClaims.claimedAnswerEntryIds.add(Number(pSub.answer));
          const pAcp = await tx.submissionByRequest(opts.conversationId as ConversationId, `acp:${opts.conversationId}:${pRec.requestId}`);
          if (pAcp?.entry != null) priorClaims.claimedAnswerEntryIds.add(Number(pAcp.entry));
        }
      } catch (err) { if (isPostWriteReadErr(err)) return false; throw err; }
    }
    if (priorClaims.claimedAnswerEntryIds.has(eid) || (opts.wakeEntryId !== undefined && priorClaims.claimedWakeEntryIds.has(opts.wakeEntryId))) return false;
    const wakeEid = opts.wakeEntryId ?? (rec?.wakeEntryId !== undefined && !priorClaims.claimedWakeEntryIds.has(rec.wakeEntryId) ? rec.wakeEntryId : undefined);
    if (wakeEid !== undefined && eid <= wakeEid) return false;
    let hasVerifiedOwnWake = false;
    if (wakeEid !== undefined && !priorClaims.claimedWakeEntryIds.has(wakeEid)) {
      let wakeEntry: EntryRecord | undefined;
      try { wakeEntry = await tx.entry(wakeEid as EntryId); } catch (err) { if (isPostWriteReadErr(err)) return false; throw err; }
      const wakeDataReq = wakeEntry && CoordinatorEventEntry.is(wakeEntry) && typeof asRecord(wakeEntry.data)?.requestId === "string" ? String(asRecord(wakeEntry.data)!.requestId).trim() : "";
      const conflictsWakeReq = Boolean(wakeDataReq && (priorClaims.claimedRequestIds.has(wakeDataReq) || (expReq && wakeDataReq !== expReq)));
      if (!conflictsWakeReq) {
        if (effBaselineEid === undefined || wakeEid > effBaselineEid) hasVerifiedOwnWake = true;
        else if (wakeEid === effBaselineEid) {
          const hasExplicitWakeReq = Boolean(ownReqValid && wakeDataReq && wakeDataReq === expReq);
          let subMatchesWake = false;
          if (!hasExplicitWakeReq && ownReqValid && expReq && typeof tx.submissionByRequest === "function") {
            try { subMatchesWake = Number((await tx.submissionByRequest(opts.conversationId as ConversationId, expReq))?.entry) === wakeEid; }
            catch (err) { if (!isPostWriteReadErr(err)) throw err; }
          }
          const ownedGen1AtAdmission = Boolean(!priorClaims.hasPriorGeneration && (curGen ?? 1) <= 1 && rec && ((rec.submissionId !== undefined && !priorClaims.claimedSubmissionIds.has(rec.submissionId)) || rec.wakeEntryId === wakeEid));
          hasVerifiedOwnWake = hasExplicitWakeReq || subMatchesWake || ownedGen1AtAdmission;
        }
      }
    }
    if (ContentPublicationEntry.is(entry)) {
      const verifiedWakeToolCall = hasVerifiedOwnWake && wakeEid !== undefined && entry.data.source?.conversationId === opts.conversationId && entry.data.source.callId
        ? await verifyWakeTurnToolCallAttributionInTx(tx, {
            conversationId: opts.conversationId, publicationEntryId: eid, wakeEntryId: wakeEid, baselineEntryId: effBaselineEid,
            expectedRequestId: ownReqValid ? expReq : undefined, callId: entry.data.source.callId,
            excludedRequestIds: priorClaims.claimedRequestIds, excludedEntryIds: priorClaims.claimedAnswerEntryIds,
          })
        : false;
      return verifyAttributedPublicationPayload({
        data: entry.data, conversationId: opts.conversationId, entryId: eid, wakeEntryId: wakeEid, baselineEntryId: effBaselineEid,
        expKey, expObl, expWake, expReq: ownReqValid ? expReq : undefined, commitmentId: opts.commitmentId,
        linkedCommitmentIds: linked.map((c) => c.id), verifiedWakeToolCall, floorAt: effFloorAt,
        allowSharedObligationFallback, excludedRequestIds: priorClaims.claimedRequestIds, excludedWakeIds: priorClaims.claimedWakeIds,
      }) ? claimPub() : false;
    }
    if ((opts.outcomeReason ?? rec?.outcomeReason) !== "assistant_replied" || wakeEid === undefined || !hasVerifiedOwnWake
        || (effBaselineEid !== undefined && wakeEid < effBaselineEid) || !AssistantEntry.is(entry) || !isNonToolCallAssistantEntry(entry)) return false;
    const entryMeta = asRecord(entry.data), entryWakeReq = typeof entryMeta?.wakeRequestId === "string" ? entryMeta.wakeRequestId.trim() : "";
    const relIds = Array.isArray(entryMeta?.relayRequestIds) ? entryMeta.relayRequestIds : undefined;
    if (entryWakeReq && (priorClaims.claimedRequestIds.has(entryWakeReq) || !ownReqValid || (entryWakeReq !== expReq && !relIds?.includes(expReq)))) return false;
    return classifyWakeAssistantEntry(entry, opts.conversationId, wakeEid).kind === "published" ? claimPub() : false;
  }
  if (!rec || rec.notificationPending === true) return false;
  const effNotified = opts.notifiedAt ?? rec.notifiedAt, minReceiptAt = Math.max(rec.createdAt, effFloorAt);
  if (typeof effNotified !== "number" || !Number.isFinite(effNotified) || effNotified <= 0 || effNotified < minReceiptAt) return false;
  for (const rk of rec.receiptKeys ?? []) {
    const rDoc = await tx.doc(DeliveryReceiptDoc, rk, { action: "assistant.event", fingerprint: rk });
    const ackWake = (rDoc.ack as { wakeId?: unknown } | undefined)?.wakeId;
    if (rDoc.phase === "complete" && (!ackWake || ackWake === rec.wakeId)) return true;
  }
  return Boolean(rec.compensatedAt !== undefined || rec.notificationId);
}

export interface SettleProactiveDeliveryPatch {
  reviewOutcome: Exclude<BackstageReviewOutcome, "pending" | "needs_evidence">;
  disposition?: HandoffDisposition; deliveryStatus?: ProactiveDeliveryStatus;
  outcomeReason?: string; publicationRef?: string; compensatedAt?: number; wakeEntryId?: number;
  notificationPending?: boolean; notificationId?: string; notifiedAt?: number; now: number;
  skipHistoricalScan?: boolean; verifiedDeliveryKey?: string;
}

export async function settleProactiveDeliveryInTx(
  tx: Tx, key: string, patch: SettleProactiveDeliveryPatch,
): Promise<ProactiveDeliveryRecord | undefined> {
  const doc = await tx.doc(ProactiveDeliveryDoc);
  ensureProactiveDeliveryState(doc);
  const rec = doc.records[key];
  if (!rec || rec.reviewOutcome === "cancelled" || rec.supersededAt !== undefined || rec.supersededByKey !== undefined || (rec.deliveryStatus === "published" && !rec.notificationPending)) return rec;
  const prevOwed = rec.deliveryStatus === "owed" || rec.deliveryStatus === "deferred";
  rec.reviewOutcome = patch.reviewOutcome;
  if (patch.disposition) rec.disposition = patch.disposition;
  if (patch.outcomeReason) rec.outcomeReason = patch.outcomeReason;
  if (patch.compensatedAt !== undefined) rec.compensatedAt = patch.compensatedAt;
  if (patch.notificationId) rec.notificationId = patch.notificationId;
  if (patch.notifiedAt !== undefined) rec.notifiedAt = patch.notifiedAt;
  if (patch.notificationPending === true) rec.notificationPending = true;
  else if (patch.notificationPending === false) delete rec.notificationPending;
  const wantsPublish = patch.reviewOutcome === "publish_requested" || patch.deliveryStatus === "published";
  const verifiedPublished = wantsPublish ? await verifyRealPublicationOrReceiptInTx(tx, {
    conversationId: rec.conversationId, targetTopicId: rec.target, publicationRef: patch.publicationRef ?? rec.publicationRef,
    deliveryRecord: rec, claim: true, outcomeReason: patch.outcomeReason, wakeEntryId: patch.wakeEntryId, notifiedAt: patch.notifiedAt,
    skipHistoricalScan: patch.skipHistoricalScan, verifiedDeliveryKey: patch.verifiedDeliveryKey,
  }) : false;
  const wakeClaimedByOther = patch.wakeEntryId !== undefined && Object.values(doc.records).some(
    (o) => o.key !== rec.key && o.conversationId === rec.conversationId && o.wakeEntryId === patch.wakeEntryId,
  );
  if (patch.wakeEntryId !== undefined && !wakeClaimedByOther && (rec.baselineEntryId === undefined || patch.wakeEntryId > rec.baselineEntryId || verifiedPublished)) {
    rec.wakeEntryId = patch.wakeEntryId;
  }
  if (patch.publicationRef && verifiedPublished) rec.publicationRef = patch.publicationRef;

  let nextDelivery = patch.deliveryStatus === "published" && !verifiedPublished ? undefined : patch.deliveryStatus;
  if (rec.disposition === "wake_owner" && patch.reviewOutcome !== "failed" && patch.reviewOutcome !== "uncertain") {
    rec.wakeSettledAt = patch.now;
    if (prevOwed || rec.preExistingOwed) rec.matterObligationPreserved = true;
    delete rec.notificationPending;
    nextDelivery = nextDelivery ?? "deferred";
  } else if (patch.reviewOutcome === "silent_decided") {
    rec.disposition = patch.disposition ?? "record";
    rec.wakeSettledAt = patch.now;
    if (rec.preExistingOwed) rec.matterObligationPreserved = true;
    if (!(rec.isCritical === true && rec.notifiedAt === undefined && patch.notificationPending !== false)) delete rec.notificationPending;
    nextDelivery = nextDelivery ?? "none";
  } else if (patch.reviewOutcome === "failed" || patch.reviewOutcome === "uncertain") {
    nextDelivery = rec.track === "requested" && nextDelivery !== "published"
      ? "owed"
      : (nextDelivery ?? (patch.reviewOutcome === "uncertain" ? "uncertain" : "failed"));
  } else if (patch.reviewOutcome === "publish_requested") {
    if (patch.notificationPending !== true) delete rec.notificationPending;
    if (verifiedPublished) {
      rec.wakeSettledAt = patch.now;
      nextDelivery = "published";
    } else {
      nextDelivery ??= prevOwed || rec.track === "requested" || rec.preExistingOwed
        ? (rec.deliveryStatus === "deferred" ? "deferred" : "owed")
        : "none";
    }
  } else if (patch.reviewOutcome === "cancelled") {
    rec.wakeSettledAt = patch.now;
    delete rec.notificationPending;
    nextDelivery ??= "none";
  }
  if (nextDelivery) rec.deliveryStatus = nextDelivery;
  if (rec.deliveryStatus !== "deferred") {
    delete rec.deferredDraftText; delete rec.deferredDisposition; delete rec.deferredReviewOutcome;
    delete rec.deferredWhyEvidence; delete rec.deferredWhyDelivery; delete rec.deferredUsedEvidenceSources; delete rec.deferredSupplementaryEventIds;
  }
  rec.updatedAt = patch.now;
  if (rec.reviewOutcome === "cancelled") {
    purgeAttachNextForRevocationsInDoc(doc, { cancelledKeys: new Set([key]) });
    await syncLinkedCommitmentsForDeliveryKeyInTx(tx, key, "cancelled", patch.now, patch.outcomeReason === "source_event_deleted");
  } else if (rec.deliveryStatus === "published" && !rec.notificationPending) {
    await syncLinkedCommitmentsForDeliveryKeyInTx(tx, key, "fulfilled", patch.now);
  }
  return rec;
}

async function syncLinkedCommitmentsForDeliveryKeyInTx(
  tx: Tx, deliveryKey: string, targetStatus: "fulfilled" | "cancelled", now: number, scrubSummary = false,
): Promise<void> {
  const continuityDoc = await tx.doc(WorkContinuityDoc);
  ensureWorkContinuityState(continuityDoc);
  let dirty = false;
  for (const c of Object.values(continuityDoc.commitments)) {
    if (c.deliveryRecordKey !== deliveryKey) continue;
    if (targetStatus === "fulfilled" && isCommitmentOwed(c)) {
      c.status = "fulfilled"; c.updatedAt = Math.max(c.updatedAt, now); dirty = true;
    } else if (targetStatus === "cancelled" && c.status !== "fulfilled" && c.status !== "cancelled") {
      c.status = "cancelled";
      if (scrubSummary) c.summary = "[已删除]";
      c.updatedAt = Math.max(c.updatedAt, now); dirty = true;
    }
  }
  if (dirty) continuityDoc.revision++;
}

export async function confirmProactiveNotificationInTx(
  tx: Tx, key: string, now: number, opts?: ConfirmProactiveNotificationOptions,
): Promise<boolean> {
  const doc = await tx.doc(ProactiveDeliveryDoc);
  ensureProactiveDeliveryState(doc);
  const rec = doc.records[key];
  if (!rec || rec.reviewOutcome === "cancelled" || rec.supersededAt !== undefined || rec.supersededByKey !== undefined
      || rec.title === "[已删除]" || rec.notificationPending !== true) {
    if (rec && (rec.reviewOutcome === "cancelled" || rec.supersededAt !== undefined)) {
      delete rec.notificationPending; delete rec.activeSendToken; delete rec.sendingLeaseUntil;
    }
    return false;
  }
  if ((opts?.expectedGeneration !== undefined && rec.generation !== opts.expectedGeneration)
      || (opts?.expectedNotificationId !== undefined && rec.notificationId !== opts.expectedNotificationId)
      || (opts?.expectedObligationId !== undefined && resolveDeliveryObligationId(rec) !== opts.expectedObligationId)
      || (opts?.expectedSendToken !== undefined && rec.activeSendToken !== opts.expectedSendToken)
      || (rec.sendingLeaseUntil !== undefined && now >= rec.sendingLeaseUntil)) return false;
  delete rec.notificationPending; delete rec.activeSendToken; delete rec.sendingLeaseUntil;
  rec.notifiedAt ??= now;
  if (rec.compensatedAt !== undefined && rec.deliveryStatus === "owed") rec.deliveryStatus = "published";
  rec.wakeSettledAt ??= now; rec.updatedAt = now;
  if (rec.deliveryStatus === "published") await syncLinkedCommitmentsForDeliveryKeyInTx(tx, key, "fulfilled", now);
  return true;
}

function purgeAttachNextForRevocationsInDoc(
  doc: ProactiveDeliveryDurableState,
  opts: { cancelledKeys?: ReadonlySet<string>; removedEvents?: ReadonlySet<string>; removedSits?: ReadonlySet<string> },
): number {
  let removed = 0;
  for (const [ck, items] of Object.entries(doc.attachNext)) {
    if (!Array.isArray(items) || !items.length) continue;
    const next = items.filter((item) => {
      const rec = item.deliveryRecordKey ? doc.records[item.deliveryRecordKey] : undefined;
      const byKey = Boolean(item.deliveryRecordKey && (opts.cancelledKeys?.has(item.deliveryRecordKey)
        || rec?.reviewOutcome === "cancelled" || rec?.supersededAt !== undefined || rec?.supersededByKey !== undefined || rec?.title === "[已删除]"));
      const evs = [...(item.sourceEventIds ?? []), ...(item.supplementaryEventIds ?? []), ...(rec?.sourceEventIds ?? [])];
      const sitId = item.situationId ?? rec?.situationId;
      const byEvent = Boolean(opts.removedEvents?.size && evs.some((id) => matchesRemovedAttachEventId(id, opts.removedEvents!)));
      const bySit = Boolean(sitId && (!opts.removedEvents?.size || !evs.length) && opts.removedSits?.has(sitId));
      if (byKey || byEvent || bySit) { removed++; return false; }
      return true;
    });
    if (next.length) doc.attachNext[ck] = next; else delete doc.attachNext[ck];
  }
  return removed;
}

function isAttachNextItemRevokedInDocs(
  item: Readonly<PrivateAttachNextItem>, doc: Readonly<ProactiveDeliveryDurableState> | undefined,
  state: Readonly<KuloDurableState> | undefined, live?: PrivateAttachLiveAuthContext,
): boolean {
  const rec = item.deliveryRecordKey ? doc?.records?.[item.deliveryRecordKey] : undefined;
  if (item.deliveryRecordKey && (!rec || rec.reviewOutcome === "cancelled" || rec.supersededAt !== undefined || rec.supersededByKey !== undefined || rec.title === "[已删除]")) return true;
  const effSourceApp = item.sourceApp ?? rec?.sourceApp, effAuthEpoch = item.authEpoch ?? rec?.authEpoch;
  if (live?.assistantDoc) {
    const asst = live.assistantDoc;
    if (effSourceApp && (!isAssistantAppActive(asst, effSourceApp) || (effAuthEpoch !== undefined && computeProactiveAuthEpoch(asst, state, item.topicId, effSourceApp) !== effAuthEpoch))) return true;
    const effSourceEpochs = item.sourceEpochs ?? rec?.sourceEpochs;
    if (effSourceEpochs) {
      for (const [k, expectedVal] of Object.entries(effSourceEpochs)) {
        const isAuth = k.startsWith("supp_auth:"), isObs = !isAuth && k.startsWith("supp_obs:");
        if (!isAuth && !isObs) continue;
        const src = k.slice(isAuth ? 10 : 9).trim();
        if (!src) continue;
        const base = src.includes(":") ? src.split(":")[0]! : src;
        if (!src.toLowerCase().startsWith("kulo:") && (isHealthAppId(src) || !isAssistantAppActive(asst, src) || asst.mutedApps?.includes(src) || asst.mutedApps?.includes(base))) return true;
        if (isAuth && computeProactiveAuthEpoch(asst, state, item.topicId, src) !== expectedVal) return true;
        if (isObs) {
          if (live.observedConnectorEpoch) { if (String(live.observedConnectorEpoch(src) ?? "") !== expectedVal) return true; continue; }
          const pe = asst.providerEpochs, oe = (asst as { connectorObservedEpochs?: Record<string, number> }).connectorObservedEpochs;
          const curP = src === "spark" || src === "spark-mail" ? Math.max(pe?.spark ?? 0, pe?.["spark-mail"] ?? 0)
            : src === "lark" ? (pe?.lark ?? 0) : src.startsWith("lark:") ? (pe?.[src] ?? 0) + (pe?.lark ?? 0)
            : src === "home-assistant" ? (pe?.["home-assistant"] ?? 0) : (pe?.[src] ?? 0) + (pe?.["macos-notifications"] ?? 0);
          const curO = src === "lark" ? (oe?.lark ?? 0) : src.startsWith("lark:") ? (oe?.[src] ?? 0) + (oe?.__lark_all__ ?? 0) : (oe?.[src] ?? 0);
          const pm = /^p(\d+):o(\d+)$/.exec(expectedVal), em = !pm ? /^e?(\d+)$/.exec(expectedVal) : null;
          if (pm ? (Number(pm[1]) !== curP || Number(pm[2]) !== curO) : em ? Number(em[1]) !== curP + curO : expectedVal !== "internal:0") return true;
        }
      }
    }
  }
  if (live?.personalityDoc) {
    const rawScopeProj = typeof item.projectScope === "string" && item.projectScope.startsWith("proj:") ? item.projectScope.slice(5).split(":")[0] || null : null;
    const projId = live.projectId !== undefined ? live.projectId : (state?.topics?.[item.topicId]?.projectId ?? rawScopeProj);
    const terms = [...forgottenForScope(live.personalityDoc, projId, "relationship"), ...forgottenForScope(live.personalityDoc, null, "relationship")];
    if (terms.length > 0 && (Boolean(findMatchingForgottenTerm(item.summary, terms)) || Boolean(item.why && findMatchingForgottenTerm(item.why, terms)))) return true;
  }
  return false;
}

export function listRecoverableProactiveDeliveries(doc: Readonly<ProactiveDeliveryDurableState> | undefined): ProactiveDeliveryRecord[] {
  return doc && isRecord(doc.records) ? Object.values(doc.records).filter(isRecoverableProactiveDelivery).sort((a, b) => a.createdAt - b.createdAt) : [];
}

export async function cancelProactiveDeliveriesForDeletedEventsInTx(
  tx: Tx, input: { eventIds?: readonly string[]; situationIds?: ReadonlySet<string>; now: number },
): Promise<number> {
  const removedEvents = new Set(input.eventIds ?? []), removedSits = input.situationIds ?? new Set<string>();
  if (!removedEvents.size && !removedSits.size) return 0;
  const [doc, continuityDoc] = await Promise.all([tx.doc(ProactiveDeliveryDoc), tx.doc(WorkContinuityDoc)]);
  ensureProactiveDeliveryState(doc); ensureWorkContinuityState(continuityDoc);
  let cancelled = 0;
  const cancelledKeys = new Set<string>();
  for (const rec of Object.values(doc.records)) {
    const matchesEvent = Boolean(rec.sourceEventIds?.some((id) => matchesRemovedAttachEventId(id, removedEvents)) || rec.deferredSupplementaryEventIds?.some((id) => matchesRemovedAttachEventId(id, removedEvents)));
    const matchesSit = (!removedEvents.size || !rec.sourceEventIds?.length) && removedSits.has(rec.situationId);
    if (!matchesEvent && !matchesSit) continue;
    cancelledKeys.add(rec.key);
    Object.assign(rec, {
      reviewOutcome: "cancelled" as const, disposition: "record" as const, deliveryStatus: "none" as const,
      outcomeReason: "source_event_deleted", title: "[已删除]", summary: "", wakeSettledAt: input.now, updatedAt: Math.max(rec.updatedAt, input.now),
    });
    delete rec.notificationPending; delete rec.preExistingOwed; delete rec.deferredDraftText; delete rec.deferredDisposition; delete rec.deferredUsedEvidenceSources; delete rec.deferredSupplementaryEventIds;
    for (const rk of rec.receiptKeys ?? []) {
      const receipt = await tx.doc(DeliveryReceiptDoc, rk, { action: "assistant.event", fingerprint: rk });
      const ackWake = (receipt.ack as { wakeId?: unknown })?.wakeId;
      if (receipt.phase === "complete" || (receipt.phase === "admitted" && ackWake && ackWake !== rec.wakeId)) continue;
      receipt.phase = "complete";
      receipt.ack = { deliveredAt: input.now, cancelled: true, ruleIds: [...rec.ruleIds], wakeId: rec.wakeId };
    }
    cancelled++;
  }
  let commitmentDirty = false;
  for (const c of Object.values(continuityDoc.commitments)) {
    const matchesDelivery = Boolean(c.deliveryRecordKey && cancelledKeys.has(c.deliveryRecordKey));
    const matchesEvidence = removedEvents.size > 0 && c.evidenceRefs.some((ref) => removedEvents.has(ref));
    if (!matchesDelivery && !matchesEvidence) continue;
    if (c.status !== "fulfilled") c.status = "cancelled";
    c.summary = "[已删除]"; c.evidenceRefs = c.status === "cancelled" ? [] : c.evidenceRefs.filter((ref) => !removedEvents.has(ref));
    c.updatedAt = Math.max(c.updatedAt, input.now); commitmentDirty = true; cancelled++;
  }
  if (commitmentDirty) continuityDoc.revision++;
  return cancelled + purgeAttachNextForRevocationsInDoc(doc, { cancelledKeys, removedEvents, removedSits });
}

export type EnqueuePrivateAttachNextInput = Omit<PrivateAttachNextItem, "id" | "createdAt" | "revision" | "sourceEventIds" | "supplementaryEventIds"> & {
  id?: string; createdAt?: number; sourceEventIds?: readonly string[]; supplementaryEventIds?: readonly string[];
};

export async function enqueuePrivateAttachNextInTx(tx: Tx, input: EnqueuePrivateAttachNextInput): Promise<PrivateAttachNextItem> {
  const [doc, stateDoc, settingsDoc, asstDoc, personalDoc] = await Promise.all([
    tx.doc(ProactiveDeliveryDoc), tx.doc(KuloStateDoc), tx.doc(KuloSettingsDoc), tx.doc(AssistantDoc), tx.doc(PersonalityDoc),
  ]);
  ensureProactiveDeliveryState(doc);
  assertAttachNextSessionMapping(stateDoc, input.topicId, input.conversationId);
  const receiverAuthEpoch = input.receiverAuthEpoch ?? computeAttachNextReceiverAuthEpoch(stateDoc, input.topicId, input.conversationId, settingsDoc?.model);
  const linkedRec = input.deliveryRecordKey ? doc.records[input.deliveryRecordKey] : undefined;
  const cleanIds = (ids?: readonly string[]) => ids?.filter((id): id is string => typeof id === "string" && id.trim().length > 0).map((id) => id.trim());
  const cleanEventIds = cleanIds(input.sourceEventIds), cleanSuppIds = cleanIds(input.supplementaryEventIds);
  const sourceApp = input.sourceApp?.trim() || linkedRec?.sourceApp, situationId = input.situationId?.trim() || linkedRec?.situationId;
  const sourceEventIds = cleanEventIds?.length ? [...new Set(cleanEventIds)] : linkedRec?.sourceEventIds;
  const mergedEpochs = Object.fromEntries(Object.entries({ ...(linkedRec?.sourceEpochs ?? {}), ...(input.sourceEpochs ?? {}) }).filter((e): e is [string, string] => typeof e[1] === "string" && e[1].length > 0));
  const authEpoch = input.authEpoch?.trim() || (sourceApp ? (linkedRec?.authEpoch ?? computeProactiveAuthEpoch(asstDoc, stateDoc, input.topicId, sourceApp)) : undefined);
  const ck = String(input.conversationId), nextRevision = (doc.attachSeq ?? 0) + 1;
  doc.attachSeq = nextRevision;
  const item: PrivateAttachNextItem = {
    ...compact({
      id: input.id?.trim() || `attach-${input.conversationId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      revision: nextRevision, conversationId: input.conversationId, topicId: input.topicId,
      summary: input.summary.trim().slice(0, 800), why: input.why?.trim().slice(0, 300), receiverAuthEpoch,
      deliveryRecordKey: input.deliveryRecordKey?.trim() || undefined, sourceApp,
      sourceEventIds: sourceEventIds?.length ? [...sourceEventIds] : undefined,
      supplementaryEventIds: cleanSuppIds?.length ? [...new Set(cleanSuppIds)] : undefined,
      sourceEpochs: Object.keys(mergedEpochs).length ? mergedEpochs : undefined, situationId, authEpoch,
      createdAt: input.createdAt ?? Date.now(),
    }),
    projectScope: input.projectScope ?? null,
  };
  if (isAttachNextItemRevokedInDocs(item, doc, stateDoc, { assistantDoc: asstDoc, personalityDoc: personalDoc, projectId: stateDoc.topics?.[input.topicId]?.projectId ?? null })) return item;
  doc.attachNext[ck] = [...(doc.attachNext[ck] ?? []).filter((x) => x.id !== item.id), item].slice(-MAX_ATTACH_PER_CONV);
  return item;
}

export const enqueuePrivateAttachNext = (harness: Harness, input: EnqueuePrivateAttachNextInput, ctx: Context = BG) =>
  harness.commit((tx) => enqueuePrivateAttachNextInTx(tx, input), ctx);

export function selectPendingAttachNext(
  doc: Readonly<ProactiveDeliveryDurableState> | undefined, conversationId: number, currentProjectScope: string | null | undefined,
  redact: (t: string) => string, state?: Readonly<KuloDurableState>, fallbackModel?: P.TopicAssistant, liveAuth?: PrivateAttachLiveAuthContext,
): { ids: string[]; tokens: PrivateAttachConsumeToken[]; block: string } {
  const list = doc?.attachNext?.[String(conversationId)];
  if (!Array.isArray(list) || !list.length) return { ids: [], tokens: [], block: "" };
  const liveTp = resolveValidAttachNextTopic(state, conversationId);
  if (!liveTp.valid) return { ids: [], tokens: [], block: "" };
  const targetScope = currentProjectScope ?? null;
  const liveReceiverEpoch = liveTp.hasTopics && liveTp.expectedTid ? computeAttachNextReceiverAuthEpoch(state, liveTp.expectedTid, conversationId, fallbackModel) : undefined;
  const matching = list.filter((item) => {
    if (Number(item.conversationId) !== Number(conversationId) || (item.projectScope ?? null) !== targetScope) return false;
    if (isAttachNextItemRevokedInDocs(item, doc, state, liveAuth)) return false;
    if (liveTp.hasTopics) {
      if (item.topicId !== liveTp.expectedTid || Number(state!.topics?.[item.topicId]?.conversationId) !== Number(conversationId)) return false;
      if (!item.receiverAuthEpoch || !item.receiverAuthEpoch.startsWith("an1:") || !liveReceiverEpoch || item.receiverAuthEpoch !== liveReceiverEpoch) return false;
    }
    return true;
  });
  if (!matching.length) return { ids: [], tokens: [], block: "" };
  const lines = matching.map((item) => `- [${formatShortUtcHm(item.createdAt)}] ${P.redactSensitiveText(redact(item.summary)).trim()}`);
  return {
    ids: matching.map((m) => m.id),
    tokens: matching.map((m) => liveTp.hasTopics
      ? { id: m.id, revision: m.revision ?? 1, projectScope: m.projectScope ?? null, ...(m.receiverAuthEpoch ? { receiverAuthEpoch: m.receiverAuthEpoch } : {}) }
      : { id: m.id, revision: m.revision ?? 1, projectScope: m.projectScope ?? null }),
    block: `<kulo_attached_notes>\n以下为幕后暂存的待顺带提示事项（仅在与当前话题自然相关时顺带提及，勿生硬播报内部标记）：\n${lines.join("\n")}\n</kulo_attached_notes>`,
  };
}

export async function consumePrivateAttachNextInTx(
  tx: Tx, conversationId: number, targets: readonly (string | PrivateAttachConsumeToken)[], harness?: Harness,
): Promise<number> {
  if (!targets.length) return 0;
  const legacyIds = new Set<string>(), tokenMap = new Map<string, PrivateAttachConsumeToken>();
  for (const t of targets) typeof t === "string" ? legacyIds.add(t) : tokenMap.set(t.id, t);
  const [doc, stateDoc, settingsDoc, asstDoc, personalDoc] = await Promise.all([
    tx.doc(ProactiveDeliveryDoc), tx.doc(KuloStateDoc), tx.doc(KuloSettingsDoc), tx.doc(AssistantDoc), tx.doc(PersonalityDoc),
  ]);
  ensureProactiveDeliveryState(doc);
  const ck = String(conversationId), prev = doc.attachNext[ck];
  if (!prev?.length) return 0;
  const liveTp = resolveValidAttachNextTopic(stateDoc, conversationId);
  const liveEpoch = liveTp.hasTopics && liveTp.expectedTid ? computeAttachNextReceiverAuthEpoch(stateDoc, liveTp.expectedTid, conversationId, settingsDoc?.model) : undefined;
  const liveAuth: PrivateAttachLiveAuthContext = {
    assistantDoc: asstDoc, personalityDoc: personalDoc,
    projectId: liveTp.expectedTid ? (stateDoc.topics?.[liveTp.expectedTid]?.projectId ?? null) : undefined,
    ...(harness ? { observedConnectorEpoch: (src) => getObservedConnectorEpoch(harness, asstDoc, src) } : {}),
  };
  let consumed = 0;
  const next = prev.filter((item) => {
    if (isAttachNextItemRevokedInDocs(item, doc, stateDoc, liveAuth)) return false;
    if (liveTp.hasTopics && (!liveTp.valid || item.topicId !== liveTp.expectedTid
        || !item.receiverAuthEpoch || !item.receiverAuthEpoch.startsWith("an1:") || !liveEpoch || item.receiverAuthEpoch !== liveEpoch)) return true;
    if (legacyIds.has(item.id)) { consumed++; return false; }
    const tok = tokenMap.get(item.id);
    if (!tok || (item.revision ?? 1) !== tok.revision || (item.projectScope ?? null) !== tok.projectScope) return true;
    if (tok.receiverAuthEpoch !== undefined && (item.receiverAuthEpoch !== tok.receiverAuthEpoch || (liveEpoch !== undefined && tok.receiverAuthEpoch !== liveEpoch))) return true;
    consumed++; return false;
  });
  if (next.length) doc.attachNext[ck] = next; else delete doc.attachNext[ck];
  return consumed;
}

export const consumePrivateAttachNext = (
  harness: Harness, conversationId: number, targets: readonly (string | PrivateAttachConsumeToken)[], ctx: Context = BG,
): Promise<number> => (targets.length ? harness.commit((tx) => consumePrivateAttachNextInTx(tx, conversationId, targets, harness), ctx) : Promise.resolve(0));

// --- Built-in `pi-durable` Request Context Extension (`core/hub-extensions.ts`) ---

export function createProactiveDeliveryExtension(deps: { getHarness: () => Harness | undefined; redact: (t: string) => string }) {
  const pendingAttachByTask = new Map<TaskId, { cid: number; tokens: PrivateAttachConsumeToken[] }>();
  return defineExtension({
    name: "kulo-proactive-delivery-continuity",
    hooks: [hook(GenerationTask, {
      beforeRequest: async ({ messages }, api, ctx) => {
        const harness = messages.length ? deps.getHarness() : undefined;
        if (!harness) return undefined;
        const cid = Number(api.conversationId);
        const [state, settingsDoc, kuloSettings, deliveryDoc, asstDoc, personalDoc] = await Promise.all([
          api.snapshot(KuloStateDoc, ctx), api.snapshot(SettingsAssistantDoc, ctx), api.snapshot(KuloSettingsDoc, ctx),
          api.snapshot(ProactiveDeliveryDoc, ctx), api.snapshot(AssistantDoc, ctx), api.snapshot(PersonalityDoc, ctx),
        ]);
        if (!isOrchestratorConversation(api.conversationId, state) || isActiveSettingsConversation(api.conversationId, settingsDoc)) return undefined;
        const tid = state?.conversationToTopic?.[String(cid)] ?? "root", topic = state?.topics?.[tid];
        if (!topic || topic.deletedAt || topic.archived || topic.assistant?.mainBrain) return undefined;
        const currentScope = topic.projectId ? projectScope(topic, await api.snapshot(KuloProjectsDoc, ctx)) : null;
        const extForgotten = [...forgottenForScope(personalDoc, topic.projectId ?? null, "relationship"), ...forgottenForScope(personalDoc, null, "relationship")];
        const memScope = await nativeMemoryScope(api, ctx), page = await api.entries({ order: "descending" }, 48, undefined, ctx);
        const windowDesc: EntryRecord[] = [];
        for (const e of page.items) { if (e.kind === "kulo.topic.handover" || CompactionEntry.is(e)) break; windowDesc.push(e); }
        const windowAsc = windowDesc.reverse();
        const projBoundary = windowAsc.findLastIndex((e) => { const p = entryProjectScope(e); return p !== undefined && p !== currentScope; });
        const scopedSlice = windowAsc.slice(projBoundary + 1), priv = privateEntryIds(scopedSlice);
        const prefs = (await api.snapshot(BuiltinMemoryDoc, ctx))?.preferences;
        const eligible = withoutRevokedEntries(memoryScopedHistory(scopedSlice, [], memScope, currentScope), prefs)
          .filter((e) => !priv.has(Number(e.id)) && !marksPrivateHealthTurn(e));
        const pubSummariesRev: string[] = [];
        let assistantTurnsAfter = 0, usedChars = 0;
        for (let i = eligible.length - 1; i >= 0; i--) {
          const e = eligible[i]!;
          if (AssistantEntry.is(e) && isNonToolCallAssistantEntry(e)) { if (++assistantTurnsAfter > 12) break; continue; }
          if (!ContentPublicationEntry.is(e) || (e.data.source?.conversationId === cid && e.data.source.callId)) continue;
          const pubProj = asRecord(e.data)?.projectScope;
          if (pubProj !== undefined && pubProj !== currentScope) continue;
          const summary = summarizeContentPublicationData(e.data, { conversationId: cid, entryId: Number(e.id), redact: deps.redact });
          if (!summary || (extForgotten.length > 0 && findMatchingForgottenTerm(summary, extForgotten))) continue;
          if (pubSummariesRev.length >= MAX_INJECTED_PUBS || usedChars + summary.length > MAX_TOTAL_PUB_CHARS) break;
          pubSummariesRev.push(summary); usedChars += summary.length;
        }
        const lastFinalAsstIdx = windowAsc.findLastIndex((e) => AssistantEntry.is(e) && isNonToolCallAssistantEntry(e));
        const attach = isNaturalForegroundUserTurnEntries(windowAsc.slice(lastFinalAsstIdx + 1))
          ? selectPendingAttachNext(deliveryDoc, cid, currentScope, deps.redact, state, kuloSettings?.model, { assistantDoc: asstDoc, personalityDoc: personalDoc, projectId: topic.projectId ?? null, observedConnectorEpoch: (src) => getObservedConnectorEpoch(harness, asstDoc, src) })
          : { ids: [], tokens: [], block: "" };
        const sections: string[] = [];
        if (pubSummariesRev.length) sections.push(`<kulo_delivered_publications>\n以下为本会话近期正式交付给用户的内容摘要（请自然衔接，用户追问其中条目时直接据此作答，勿复述内部标记）：\n${pubSummariesRev.reverse().join("\n")}\n</kulo_delivered_publications>`);
        if (attach.block) sections.push(attach.block);
        if (!sections.length) return undefined;
        const insertAt = findSafeTurnUserInsertionIndex(messages);
        if (insertAt === null) return undefined;
        if (attach.tokens.length) {
          pendingAttachByTask.set(api.taskId, { cid, tokens: attach.tokens });
          if (pendingAttachByTask.size > 128) { const oldest = pendingAttachByTask.keys().next().value; if (oldest !== undefined) pendingAttachByTask.delete(oldest); }
        }
        return { messages: [...messages.slice(0, insertAt), { role: "user" as const, content: sections.join("\n\n"), timestamp: api.now() }, ...messages.slice(insertAt)] };
      },
      afterRun: async (run, api, ctx) => {
        const pending = pendingAttachByTask.get(api.taskId);
        pendingAttachByTask.delete(api.taskId);
        if (!pending || ctx.abortSignal?.aborted) return undefined;
        const harness = deps.getHarness(), committed = harness ? await api.entry(run.answer, ctx).catch(() => undefined) : undefined;
        if (harness && committed) await consumePrivateAttachNext(harness, pending.cid, pending.tokens, ctx).catch(() => {});
        return undefined;
      },
    })],
  });
}
