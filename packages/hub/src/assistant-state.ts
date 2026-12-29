import { randomUUID } from "node:crypto";
import { defineDoc, type JsonObject } from "@earendil-works/pi-durable";
import {
  APPLE_HEALTH_CATEGORIES, AppleHealthExtConfigSchema, compareAssistantItems, defaultAssistantItemTtlMs, defaultQuietHours,
  isAssistantDecisionItem, isAssistantItemExpired, MAX_ASSISTANT_WATCH_RULES,
  type AmbientLocalEngine, type AppleHealthExtConfig, type AppleHealthOwnerConfig,
  type AssistantBackgroundModelStatus, type AssistantDismissTarget, type AssistantItemKind, type AssistantItemView,
  type AssistantMatterIdentity, type AssistantPendingAction,
  type AssistantQuietHours, type AssistantWatchRule, type AssistantWatchRuleStatus,
  type HomeAssistantAnnounceConfig, type HomeAssistantSentinelConfig,
} from "@kulo/protocol";
import {
  applyOutgoingAnchorSettlement, applyOutgoingIntentToSituationAnchors, buildAssistantMatterIdentity,
  buildCoordinatorPromptPayload, buildOutgoingSqlFilter, buildSorterSystemPrompt,
  canCoordinatorOperateOnItem, classifyOutgoingReplyIntent, collectIncomingMessageIds,
  computePendingActionPayloadHash, computeWatchRuleVersion, COORDINATOR_SYSTEM_PROMPT,
  deriveMatterSituationKey, doesOutgoingMatchMatter, doesWatchRuleStructurallyMatchEvents,
  evaluateOutgoingResolution, fallbackCoordinatorDecision, hasOpenSituationPromise, isCompatibleAssistantAccount,
  isHealthAppId, isLarkAppId, isPassiveDevToolApp, isSameAssistantAppFamily, isSparkAppId,
  LARK_BUNDLES, matchesRuleToken, matchesWatchRuleApp, normalizeSorterDisposition,
  parseCoordinatorDecision, parseSorterOutput, resolvePendingActionFullBody, settleOutgoingAnchorsForSituation,
  situationIdFromKey, SORTER_BASELINE, SORTER_SYSTEM_PROMPT, syncSituationPromiseRollup,
  type AssistantAnchorPromiseRecord, type CoordinatorDecision, type OutgoingMatchTarget, type OutgoingResolutionEval, type SorterParsedResult,
} from "./assistant-matter.js";
import { KuloHttpError } from "./core/errors.js";
import { compact, isRecord } from "./core/validation.js";

export {
  applyOutgoingAnchorSettlement, applyOutgoingIntentToSituationAnchors, buildAssistantMatterIdentity,
  buildCoordinatorPromptPayload, buildOutgoingSqlFilter, buildSorterSystemPrompt,
  canCoordinatorOperateOnItem, classifyOutgoingReplyIntent, collectIncomingMessageIds,
  computePendingActionPayloadHash, computeWatchRuleVersion, COORDINATOR_SYSTEM_PROMPT,
  deriveMatterSituationKey, doesOutgoingMatchMatter, doesWatchRuleStructurallyMatchEvents,
  evaluateOutgoingResolution, fallbackCoordinatorDecision, hasOpenSituationPromise, isCompatibleAssistantAccount,
  isHealthAppId, isLarkAppId, isPassiveDevToolApp, isSameAssistantAppFamily, isSparkAppId,
  LARK_BUNDLES, matchesRuleToken, matchesWatchRuleApp, normalizeSorterDisposition,
  parseCoordinatorDecision, parseSorterOutput, resolvePendingActionFullBody, settleOutgoingAnchorsForSituation,
  situationIdFromKey, SORTER_BASELINE, SORTER_SYSTEM_PROMPT, syncSituationPromiseRollup,
  type AssistantAnchorPromiseRecord, type CoordinatorDecision, type OutgoingMatchTarget, type OutgoingResolutionEval, type SorterParsedResult,
};

export function mergeOutgoingResolutionIntoSituationInDoc(
  doc: AssistantDurableState,
  sitId: string,
  evals: ReadonlyArray<Pick<OutgoingResolutionEval, "settledMessageIds" | "anchorPromises" | "promiseEvent" | "latestReply"> | undefined>,
  fallbackPromise?: import("./assistant-ledger.js").StoredAssistantEvent,
): void {
  const sit = doc.situations[sitId];
  if (!sit) return;
  const item = doc.items.find((i) => i.situationId === sitId && !isAssistantDecisionItem(i));
  const settledSet = new Set<string>();
  const map: Record<string, AssistantAnchorPromiseRecord> = { ...(sit.anchorPromises ?? {}) };
  let maxRepliedAt = sit.repliedAt ?? 0;
  for (const ev of evals) {
    if (!ev) continue;
    if (ev.latestReply) maxRepliedAt = Math.max(maxRepliedAt, ev.latestReply.occurredAt);
    if (ev.promiseEvent) maxRepliedAt = Math.max(maxRepliedAt, ev.promiseEvent.occurredAt);
    const evOpenPromises = new Set<string>();
    for (const [ak, nextP] of Object.entries(ev.anchorPromises ?? {})) {
      const prev = map[ak];
      const promisedAt = Math.max(prev?.promisedAt ?? 0, nextP.promisedAt);
      const promiseEventId = nextP.promisedAt >= (prev?.promisedAt ?? 0) ? (nextP.promiseEventId ?? prev?.promiseEventId) : prev?.promiseEventId;
      const maxComp = Math.max(prev?.completedAt ?? 0, nextP.completedAt ?? 0);
      const merged = compact({ promisedAt, promiseEventId, completedAt: maxComp >= promisedAt ? maxComp : undefined });
      map[ak] = merged;
      maxRepliedAt = Math.max(maxRepliedAt, promisedAt, maxComp);
      if ((merged.completedAt ?? 0) < merged.promisedAt) {
        // Newer promise overrides any earlier settled mark on the same anchor (`#101` Row 4).
        settledSet.delete(ak);
        evOpenPromises.add(ak);
      }
    }
    for (const id of ev.settledMessageIds ?? []) {
      if (!id || evOpenPromises.has(id)) continue;
      settledSet.add(id);
      const p = map[id];
      if (p && (p.completedAt ?? 0) < p.promisedAt) map[id] = { ...p, completedAt: Math.max(maxRepliedAt, p.promisedAt) };
    }
  }
  if (fallbackPromise && !Object.values(map).some((p) => p.promiseEventId === fallbackPromise.id)) {
    const pAnchor = fallbackPromise.messageMeta?.replyToMessageId?.trim() || sit.incomingMessageIds?.[0] || "__situation__";
    if (!settledSet.has(pAnchor)) {
      const prev = map[pAnchor];
      const promisedAt = Math.max(prev?.promisedAt ?? 0, fallbackPromise.occurredAt);
      const maxComp = prev?.completedAt ?? 0;
      map[pAnchor] = compact({ promisedAt, promiseEventId: fallbackPromise.id, completedAt: maxComp >= promisedAt ? maxComp : undefined });
      maxRepliedAt = Math.max(maxRepliedAt, promisedAt);
    }
  }
  if (maxRepliedAt > 0) sit.repliedAt = maxRepliedAt;
  if (Object.keys(map).length > 0) {
    sit.anchorPromises = map;
    syncSituationPromiseRollup(sit);
  }
  if (sit.incomingMessageIds?.length && settledSet.size > 0) {
    const openFor = (id: string) => Boolean(map[id] && (map[id]!.completedAt ?? 0) < map[id]!.promisedAt);
    const remaining = sit.incomingMessageIds.filter((id) => !settledSet.has(id) || openFor(id));
    if (remaining.length !== sit.incomingMessageIds.length) {
      applyOutgoingAnchorSettlement(sit, { remainingAnchors: remaining, matchedAnchor: sit.incomingMessageIds.find((id) => !remaining.includes(id)) }, item);
    }
  }
  if (item && hasOpenSituationPromise(sit)) item.kind = "alert";
}

export type AssistantSituationRecord = {
  id: string; key: string; title: string; sourceApp: string; sourceLabel: string;
  status: "open" | "resolved" | "dismissed";
  matterIdentity?: AssistantMatterIdentity;
  incomingMessageIds?: string[];
  anchorPromises?: Record<string, AssistantAnchorPromiseRecord>;
  eventIds?: string[]; linkedTopicId?: string; snapshotRef?: string; lastEscalatedAt?: number; lastWokenAt?: number; updatedAt: number;
  readAt?: number; repliedAt?: number; promisedAt?: number; completedAt?: number; promiseEventId?: string;
  cardEvictedAt?: number; lastItemRevision?: number;
};
export type AssistantBackgroundModelPersisted = {
  bindingKey?: string; followBindingKey?: string; consent?: "granted" | "declined";
  selectionStamp?: string; editorBound?: boolean;
  mode: AssistantBackgroundModelStatus["mode"] | "auto"; // Legacy "auto" is treated as off.
  engine?: AmbientLocalEngine; modelId?: string; providerId?: string; clientId?: string; port?: number; revision: number;
};
export type AssistantDurableState = {
  providerEpochs?: Record<string, number>;
  revision: number; enabled: boolean; mutedApps: string[]; notificationDevicesBound?: boolean;
  backgroundModel: AssistantBackgroundModelPersisted;
  spark?: { enabled: boolean }; appleHealth?: AppleHealthOwnerConfig; appleHealthExt?: AppleHealthExtConfig;
  homeAssistant?: { enabled: boolean; baseUrl?: string; bindingId?: string; boundNodeId?: string; sentinel?: HomeAssistantSentinelConfig; announce?: HomeAssistantAnnounceConfig };
  lark?: { enabled: boolean; selectedProfiles: string[] };
  watchRules?: AssistantWatchRule[]; quietHours?: AssistantQuietHours;
  nextActionSeq?: number;
  assistantRevision: number; situations: Record<string, AssistantSituationRecord>; items: AssistantItemView[];
};

export const NEUTRAL_HEALTH_NOTIFICATION_SUMMARY_ZH = "你有一条新的健康与训练更新";
const MAX_ITEMS = 12, MAX_FYI = 4, MAX_FYI_APP = 2, MAX_SITS = 200;

export const plainJson = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const posInt = (v: unknown) => (Number.isSafeInteger(v) && (v as number) >= 1 ? (v as number) : 1);
export const defaultAppleHealthConfig = (): AppleHealthOwnerConfig =>
  ({ enabled: false, aiAccessEnabled: false, retentionDays: 0, allowedCategories: [...APPLE_HEALTH_CATEGORIES] });
export const defaultAppleHealthExtConfig = (): AppleHealthExtConfig => AppleHealthExtConfigSchema.parse({});

export function isAssistantSourceEnabled(doc: Readonly<AssistantDurableState> | undefined, appId: string): boolean {
  if (!doc) return false;
  const raw = appId.trim(), norm = raw.toLowerCase();
  if (norm === "assistant" || norm === "kulo:handoff" || norm.startsWith("kulo:")) return true;
  if (norm === "home-assistant") return Boolean(doc.homeAssistant?.enabled);
  if (norm === "lark") return Boolean(doc.lark?.enabled);
  if (norm.startsWith("lark:")) {
    const profiles = doc.lark?.selectedProfiles;
    return Boolean(doc.lark?.enabled && (!profiles?.length || profiles.includes(raw.slice(5))));
  }
  if (isLarkAppId(norm)) return Boolean(doc.lark?.enabled || doc.enabled);
  if (isHealthAppId(norm)) return Boolean(doc.appleHealth?.enabled && doc.appleHealth?.aiAccessEnabled && doc.appleHealthExt?.sourceState !== "owner_paused");
  if (norm === "spark" || norm === "spark-mail") return Boolean(doc.spark?.enabled);
  return isSparkAppId(norm) ? Boolean(doc.spark?.enabled || doc.enabled) : Boolean(doc.enabled);
}
export function hasMutedAssistantApp(
  mutedApps: readonly string[] | undefined,
  ...candidates: Array<string | undefined>
): boolean {
  if (!mutedApps?.length) return false;
  for (const cand of candidates) {
    const norm = cand?.trim().toLowerCase();
    if (norm && mutedApps.some((m) => m.trim().toLowerCase() === norm)) return true;
  }
  return false;
}
export const isAssistantAppActive = (doc: Readonly<AssistantDurableState> | undefined, appId: string) =>
  Boolean(doc && isAssistantSourceEnabled(doc, appId) && !hasMutedAssistantApp(doc.mutedApps, appId));

export const AssistantDoc = defineDoc<AssistantDurableState & JsonObject>({
  kind: "kulo.assistant", version: 1, scope: "session",
  initial: (): AssistantDurableState & JsonObject => ({
    revision: 1, enabled: false, quietHours: defaultQuietHours(), appleHealth: defaultAppleHealthConfig(), mutedApps: [],
    backgroundModel: { mode: "off", revision: 1 }, assistantRevision: 1, situations: {}, items: [],
  }) as unknown as AssistantDurableState & JsonObject,
  checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 16,
});

export function ensureAssistantState(doc: AssistantDurableState) {
  doc.revision = posInt(doc.revision);
  if (typeof doc.enabled !== "boolean") doc.enabled = false;
  doc.appleHealth ??= defaultAppleHealthConfig();
  if (!Array.isArray(doc.mutedApps)) doc.mutedApps = [];
  const background = doc.backgroundModel;
  if (!isRecord(background) || (background.mode !== "off" && background.mode !== "kulo-provider" && background.mode !== "local-managed")) {
    doc.backgroundModel = { mode: "off", revision: posInt(background?.revision) };
  } else background.revision = posInt(background.revision);
  doc.assistantRevision = posInt(doc.assistantRevision);
  if (doc.nextActionSeq !== undefined && (!Number.isSafeInteger(doc.nextActionSeq) || doc.nextActionSeq < 0)) {
    doc.nextActionSeq = 0;
  }
  if (!isRecord(doc.situations)) doc.situations = {};
  if (!Array.isArray(doc.items)) doc.items = [];
}

export const hasUnfinishedSituationObligation = (s: Readonly<AssistantSituationRecord>): boolean =>
  s.status === "open" || hasOpenSituationPromise(s);

export const selectActiveAssistantItems = (items: readonly AssistantItemView[] | undefined, now = Date.now()): AssistantItemView[] =>
  Array.isArray(items) && items.length ? plainJson(items.filter((i) => !isAssistantItemExpired(i, now)).sort(compareAssistantItems)) : [];
export const findSituationByKey = (doc: Readonly<AssistantDurableState>, key: string) =>
  Object.values(doc.situations).find((s) => s.key === key);

function setSit(doc: AssistantDurableState, sitId: string, status: "resolved" | "dismissed", now: number, onlyOpen = false) {
  const s = doc.situations[sitId];
  if (!s || (onlyOpen && s.status !== "open")) return;
  s.status = status;
  if (status === "dismissed") s.readAt = now;
  s.updatedAt = now;
}
function removeAt(doc: AssistantDurableState, idx: number, status: "resolved" | "dismissed", now: number, onlyOpen = false) {
  const [rem] = doc.items.splice(idx, 1);
  if (rem) {
    const s = doc.situations[rem.situationId];
    if (s) s.lastItemRevision = Math.max(s.lastItemRevision ?? 0, rem.revision);
    if (!doc.items.some((x) => x.situationId === rem.situationId)) {
      setSit(doc, rem.situationId, status, now, onlyOpen);
    }
  }
  return rem;
}
function evictCardOnlyAt(doc: AssistantDurableState, idx: number, now: number) {
  const [rem] = doc.items.splice(idx, 1);
  if (rem) {
    const s = doc.situations[rem.situationId];
    if (s) {
      s.cardEvictedAt = now;
      s.lastItemRevision = Math.max(s.lastItemRevision ?? 0, rem.revision);
    }
  }
  return rem;
}
function pruneSits(doc: AssistantDurableState) {
  const all = Object.values(doc.situations), active = new Set(doc.items.map((i) => i.situationId));
  if (all.length > MAX_SITS) {
    // Never silently delete open or promised obligations just because their right-rail card aged out.
    const prunable = all
      .filter((e) => !active.has(e.id) && !hasUnfinishedSituationObligation(e))
      .sort((a, b) => a.updatedAt - b.updatedAt);
    prunable.slice(0, all.length - MAX_SITS).forEach((e) => delete doc.situations[e.id]);
  }
}
function stripExpired(doc: AssistantDurableState, now: number, excludeSitId?: string): number {
  ensureAssistantState(doc);
  let removed = 0;
  const kept: AssistantItemView[] = [];
  for (const item of doc.items) {
    if (item.situationId !== excludeSitId && isAssistantItemExpired(item, now)) {
      removed++;
      const s = doc.situations[item.situationId];
      if (s) {
        s.cardEvictedAt = now;
        s.lastItemRevision = Math.max(s.lastItemRevision ?? 0, item.revision);
      }
    } else kept.push(item);
  }
  if (removed) doc.items = kept;
  return removed;
}
export function pruneExpiredAssistantItemsInDoc(doc: AssistantDurableState, now: number): number {
  const n = stripExpired(doc, now);
  if (n) {
    doc.assistantRevision++;
    pruneSits(doc);
  }
  return n;
}
function evictOldest(doc: AssistantDurableState, pred: (i: AssistantItemView) => boolean, now: number): boolean {
  let oldest = -1;
  for (let i = 0; i < doc.items.length; i++) {
    const c = doc.items[i]!, p = oldest >= 0 ? doc.items[oldest]! : undefined;
    if (pred(c) && (!p || c.updatedAt < p.updatedAt || (c.updatedAt === p.updatedAt && c.id.localeCompare(p.id) > 0))) oldest = i;
  }
  return oldest >= 0 && Boolean(evictCardOnlyAt(doc, oldest, now));
}

const isLockedDecisionItem = (x: AssistantItemView): boolean =>
  x.pendingAction?.executionState === "dispatched" || x.pendingAction?.executionState === "unknown";

export function upsertAssistantCardInDoc(
  doc: AssistantDurableState,
  i: {
    situationId: string; situationKey: string; kind: AssistantItemKind; sourceApp: string; sourceLabel: string;
    envName?: string; title: string; summary: string; primaryActionLabel?: string;
    pendingAction?: AssistantPendingAction; matterIdentity?: AssistantMatterIdentity;
    incomingMessageIds?: readonly string[];
    linkedTopicId?: string; snapshotRef?: string; eventIds?: string[];
    lastWokenAt?: number; expiresAt?: number; now: number; rulesOnly?: boolean;
  },
): AssistantItemView {
  ensureAssistantState(doc);
  const inDec = i.kind === "decision" || Boolean(i.pendingAction);
  const pre = doc.items.find((x) => x.situationId === i.situationId);
  if (pre && isAssistantDecisionItem(pre) && !inDec) return pre;

  // Never overwrite a locked (`dispatched` / `unknown`) confirmation card in place (MF-03).
  // A bare decision refresh without a new pendingAction returns the locked card untouched;
  // a fresh pendingAction spawns an independent new card while keeping the locked card intact.
  const lockedExisting = doc.items.filter((x) => x.situationId === i.situationId && isLockedDecisionItem(x));
  if (lockedExisting.length && !i.pendingAction) return lockedExisting[0]!;

  stripExpired(doc, i.now, i.situationId);
  const curSit = doc.situations[i.situationId];
  const matterIdentity = i.matterIdentity ? plainJson(i.matterIdentity) : curSit?.matterIdentity;
  if (i.pendingAction && lockedExisting.length) {
    const candBody = resolvePendingActionFullBody(i.pendingAction);
    const candBinding = matterIdentity && !i.pendingAction.binding?.matter
      ? { ...i.pendingAction.binding, matter: matterIdentity }
      : i.pendingAction.binding;
    const candHash = computePendingActionPayloadHash({
      ...i.pendingAction, fullBody: candBody, ...(candBinding ? { binding: candBinding } : {}),
    });
    const dupLocked = lockedExisting.find((x) =>
      x.pendingAction!.actionId === i.pendingAction!.actionId
      && (x.pendingAction!.payloadHash ?? computePendingActionPayloadHash(x.pendingAction!)) === candHash);
    if (dupLocked) return dupLocked;
  }

  const mergedMsgIds = i.incomingMessageIds?.length || curSit?.incomingMessageIds?.length
    ? [...new Set([...(curSit?.incomingMessageIds ?? []), ...(i.incomingMessageIds ?? [])])].slice(-32)
    : undefined;
  const mergedEventIds = i.eventIds?.length || curSit?.eventIds?.length
    ? [...new Set([...(curSit?.eventIds ?? []), ...(i.eventIds ?? [])])].slice(-32)
    : undefined;
  doc.situations[i.situationId] = compact({
    readAt: curSit?.readAt, repliedAt: curSit?.repliedAt, promisedAt: curSit?.promisedAt,
    completedAt: curSit?.completedAt, promiseEventId: curSit?.promiseEventId,
    anchorPromises: curSit?.anchorPromises ? plainJson(curSit.anchorPromises) : undefined,
    lastItemRevision: curSit?.lastItemRevision,
    id: i.situationId, key: i.situationKey, title: i.title.slice(0, 120),
    sourceApp: i.sourceApp, sourceLabel: i.sourceLabel, status: "open" as const,
    matterIdentity, incomingMessageIds: mergedMsgIds,
    eventIds: mergedEventIds, linkedTopicId: i.linkedTopicId ?? curSit?.linkedTopicId,
    snapshotRef: i.snapshotRef ?? (i.eventIds ? undefined : curSit?.snapshotRef),
    lastEscalatedAt: i.now, lastWokenAt: i.lastWokenAt ?? curSit?.lastWokenAt, updatedAt: i.now,
  });

  const idx = doc.items.findIndex((x) => x.situationId === i.situationId && !isLockedDecisionItem(x));
  const prev = idx >= 0 ? doc.items[idx]! : undefined;
  const cleanPa = i.pendingAction ? plainJson(i.pendingAction) : undefined;
  let pendingAction = prev ? (cleanPa ?? prev.pendingAction) : cleanPa;
  let isFreshAction = false;
  if (pendingAction) {
    const hadNoHash = !pendingAction.payloadHash;
    const hadValidHash = Boolean(pendingAction.payloadHash && pendingAction.payloadHash === computePendingActionPayloadHash(pendingAction));
    const fullBody = resolvePendingActionFullBody(pendingAction);
    const enrichedBinding = matterIdentity && !pendingAction.binding?.matter
      ? { ...pendingAction.binding, matter: matterIdentity }
      : pendingAction.binding;
    const enrichedAction: AssistantPendingAction = {
      ...pendingAction,
      fullBody,
      ...(enrichedBinding ? { binding: enrichedBinding } : {}),
    };
    const payloadHash = hadNoHash || hadValidHash
      ? computePendingActionPayloadHash(enrichedAction)
      : pendingAction.payloadHash!;
    const samePrevAction = Boolean(
      prev?.pendingAction
      && prev.pendingAction.actionId === pendingAction.actionId
      && (prev.pendingAction.payloadHash ?? computePendingActionPayloadHash(prev.pendingAction)) === payloadHash,
    );
    if (!samePrevAction) {
      isFreshAction = true;
      const nextSeq = Math.max((doc.nextActionSeq ?? 0) + 1, pendingAction.actionRevision ?? 0);
      doc.nextActionSeq = nextSeq;
      pendingAction = { ...enrichedAction, payloadHash, actionRevision: nextSeq };
    } else {
      pendingAction = {
        ...enrichedAction,
        payloadHash,
        actionRevision: prev!.pendingAction!.actionRevision ?? pendingAction.actionRevision ?? 1,
      };
    }
  }
  const nextDec = i.kind === "decision" || Boolean(pendingAction);
  const ttl = inDec ? undefined : defaultAssistantItemTtlMs(i.kind, i.sourceApp);
  const expiresAt = nextDec ? undefined : (i.expiresAt ?? (ttl !== undefined ? i.now + ttl : undefined));
  const nextRevision = isFreshAction && pendingAction?.actionRevision
    ? Math.max(pendingAction.actionRevision, (prev?.revision ?? curSit?.lastItemRevision ?? 0) + 1)
    : prev ? prev.revision + 1 : (curSit?.lastItemRevision ?? 0) + 1;
  doc.situations[i.situationId]!.lastItemRevision = nextRevision;
  const base = prev && !isFreshAction
    ? (({ expiresAt: _e, ...rest }) => rest)(prev)
    : {
        id: nextDec && pendingAction?.actionRevision
          ? `asst-${i.situationId}-act-${pendingAction.actionRevision}`
          : `asst-${i.situationId}`,
        situationId: i.situationId,
        createdAt: i.now,
      };
  const card = compact({
    ...base, revision: nextRevision, kind: (nextDec ? "decision" : i.kind) as AssistantItemKind,
    sourceApp: i.sourceApp, sourceLabel: i.sourceLabel, envName: i.envName,
    matterIdentity,
    title: i.title.slice(0, 120), summary: i.summary.slice(0, 400), primaryActionLabel: i.primaryActionLabel?.slice(0, 40),
    pendingAction, linkedTopicId: i.linkedTopicId ?? prev?.linkedTopicId, updatedAt: i.now, expiresAt, rulesOnly: i.rulesOnly || undefined,
  }) as AssistantItemView;

  if (idx >= 0) doc.items.splice(idx, 1);
  doc.items.unshift(card);

  const isFyi = (x: AssistantItemView) => !isAssistantDecisionItem(x) && x.kind === "fyi" && x.sourceApp !== "home-assistant";
  if (isFyi(card)) {
    while (doc.items.filter((x) => isFyi(x) && x.sourceApp === card.sourceApp).length > MAX_FYI_APP &&
      evictOldest(doc, (x) => isFyi(x) && x.sourceApp === card.sourceApp && x.id !== card.id, i.now)) {}
    while (doc.items.filter(isFyi).length > MAX_FYI && evictOldest(doc, (x) => isFyi(x) && x.id !== card.id, i.now)) {}
  }
  doc.items.sort(compareAssistantItems);
  while (doc.items.length > MAX_ITEMS) {
    let eIdx = doc.items.findLastIndex((c) => {
      const sit = doc.situations[c.situationId];
      return !isAssistantDecisionItem(c) && c.id !== card.id && !hasOpenSituationPromise(sit);
    });
    if (eIdx < 0) eIdx = doc.items.findLastIndex((c) => !isAssistantDecisionItem(c) && c.id !== card.id);
    if (eIdx < 0) eIdx = doc.items.findLastIndex((c) => !isAssistantDecisionItem(c));
    if (eIdx < 0) break;
    evictCardOnlyAt(doc, eIdx, i.now);
  }
  doc.assistantRevision++;
  pruneSits(doc);
  return card;
}

export function muteAssistantAppInDoc(
  doc: AssistantDurableState, mutedApp: string, now: number, opts: { skipAssistantRevisionBump?: boolean } = {},
) {
  ensureAssistantState(doc);
  const clean = mutedApp.trim(), norm = clean.toLowerCase();
  if (!clean || clean.length > 255) return { mutedAdded: false, removedCount: 0 };
  const mutedAdded = !hasMutedAssistantApp(doc.mutedApps, clean);
  if (mutedAdded) {
    doc.mutedApps = [...doc.mutedApps, clean].slice(0, 256);
    doc.revision++;
  }
  let removedCount = 0;
  doc.items = doc.items.filter((item) => {
    const src = item.sourceApp?.trim().toLowerCase() ?? "";
    const base = src.includes(":") ? src.split(":")[0]! : src;
    if ((src !== norm && base !== norm) || isAssistantDecisionItem(item)) return true;
    removedCount++;
    setSit(doc, item.situationId, "dismissed", now);
    return false;
  });
  if (removedCount && !opts.skipAssistantRevisionBump) doc.assistantRevision++;
  return { mutedAdded, removedCount };
}

export function unmuteAssistantAppInDoc(doc: AssistantDurableState, appId: string): boolean {
  ensureAssistantState(doc);
  const norm = appId.trim().toLowerCase();
  if (!norm || !hasMutedAssistantApp(doc.mutedApps, norm)) return false;
  doc.mutedApps = doc.mutedApps.filter((a) => a.trim().toLowerCase() !== norm);
  return true;
}

export function dismissAssistantItemInDoc(
  doc: AssistantDurableState, itemId: string, expectedRevision: number, opts: { muteApp?: boolean; now: number },
): { removed: AssistantItemView; mutedApp?: string } | { conflict: true } | { missing: true } {
  ensureAssistantState(doc);
  const idx = doc.items.findIndex((i) => i.id === itemId);
  if (idx < 0) return { missing: true };
  const target = doc.items[idx]!;
  if (target.revision !== expectedRevision) return { conflict: true };
  removeAt(doc, idx, "dismissed", opts.now);
  const mutedApp = opts.muteApp && target.sourceApp ? target.sourceApp : undefined;
  if (mutedApp) muteAssistantAppInDoc(doc, mutedApp, opts.now, { skipAssistantRevisionBump: true });
  doc.assistantRevision++;
  return compact({ removed: target, mutedApp });
}

export function dismissAssistantItemsInDoc(doc: AssistantDurableState, targets: readonly AssistantDismissTarget[], now: number) {
  ensureAssistantState(doc);
  const expiredCount = stripExpired(doc, now), dismissedIds: string[] = [], skippedIds: string[] = [], seen = new Set<string>();
  for (const t of targets) {
    if (seen.has(t.id)) continue;
    seen.add(t.id);
    const idx = doc.items.findIndex((i) => i.id === t.id);
    if (idx < 0) continue;
    const item = doc.items[idx]!;
    if (isAssistantDecisionItem(item) || item.revision !== t.expectedRevision || item.updatedAt !== t.expectedUpdatedAt) {
      skippedIds.push(t.id);
      continue;
    }
    removeAt(doc, idx, "dismissed", now);
    dismissedIds.push(item.id);
  }
  const changed = dismissedIds.length > 0 || expiredCount > 0;
  if (changed) {
    doc.assistantRevision++;
    pruneSits(doc);
  }
  return { dismissedIds, skippedIds, expiredCount, changed };
}
export function resolveAssistantItemInDoc(doc: AssistantDurableState, pred: (i: AssistantItemView) => boolean, now: number) {
  ensureAssistantState(doc);
  const idx = doc.items.findIndex(pred);
  if (idx < 0 || isAssistantDecisionItem(doc.items[idx]!)) return null;
  const match = removeAt(doc, idx, "resolved", now)!;
  doc.assistantRevision++;
  return match;
}

export function settleOutgoingBatchInDoc(
  doc: AssistantDurableState,
  opts: {
    ids: ReadonlySet<string>;
    cardlessSitIds: ReadonlySet<string>;
    out: readonly import("./assistant-ledger.js").StoredAssistantEvent[];
    matches: (
      item: Pick<AssistantItemView, "kind" | "pendingAction" | "sourceApp" | "title" | "updatedAt" | "matterIdentity">,
      sit: AssistantSituationRecord | undefined,
      ev: import("./assistant-ledger.js").StoredAssistantEvent,
    ) => boolean;
    redactSummary: (body: string) => string;
    ts: number;
  },
): number {
  let n = 0;
  for (const id of opts.ids) {
    const live = doc.items.find((i) => i.id === id);
    const sit = live && doc.situations[live.situationId];
    if (!live || !sit || !isAssistantAppActive(doc, live.sourceApp)) continue;
    const baseUpdatedAt = live.updatedAt;
    let changed = false;
    for (const ev of opts.out) {
      const replyAnchor = ev.messageMeta?.replyToMessageId?.trim();
      const hasOpenAnchorPromise = Boolean(
        replyAnchor && sit.anchorPromises?.[replyAnchor]
        && (sit.anchorPromises[replyAnchor]!.completedAt ?? 0) < sit.anchorPromises[replyAnchor]!.promisedAt,
      );
      const hasPendingAnchor = Boolean(replyAnchor && (sit.incomingMessageIds?.includes(replyAnchor) || hasOpenAnchorPromise));
      const isDupPromise = Boolean(
        ev.id && (ev.id === sit.promiseEventId || Object.values(sit.anchorPromises ?? {}).some((p) => p.promiseEventId === ev.id)),
      );
      if (!opts.matches({ ...live, updatedAt: baseUpdatedAt }, sit, ev)
          || (!hasPendingAnchor && !sit.incomingMessageIds?.length && !hasOpenSituationPromise(sit) && ev.occurredAt < (sit.repliedAt ?? 0))
          || isDupPromise) continue;
      const anchorOutcome = settleOutgoingAnchorsForSituation(sit, ev);
      if (!anchorOutcome.settledAll && !anchorOutcome.matchedAnchor) continue;
      sit.repliedAt = Math.max(sit.repliedAt ?? 0, ev.occurredAt);
      changed = true;
      const intent = classifyOutgoingReplyIntent(ev.body);
      applyOutgoingIntentToSituationAnchors(sit, ev, anchorOutcome, intent, live);
      if (intent === "promise") {
        live.kind = "alert";
        live.summary = opts.redactSummary(ev.body);
      }
    }
    if (!changed) continue;
    const hasOpenAnchors = Boolean(sit.incomingMessageIds && sit.incomingMessageIds.length > 0);
    const hasOpenPromise = hasOpenSituationPromise(sit);
    if (!hasOpenAnchors && !hasOpenPromise) {
      resolveAssistantItemInDoc(doc, (i) => i.id === id, opts.ts);
    } else {
      live.updatedAt = opts.ts;
      live.revision++;
      doc.assistantRevision++;
    }
    n++;
  }
  for (const sitId of opts.cardlessSitIds) {
    const sit = doc.situations[sitId];
    if (!sit || sit.status !== "open" || doc.items.some((i) => i.situationId === sitId) || !isAssistantAppActive(doc, sit.sourceApp)) continue;
    const baseUpdatedAt = sit.updatedAt;
    let changed = false;
    for (const ev of opts.out) {
      const syn = { kind: "alert" as const, sourceApp: sit.sourceApp, title: sit.title, updatedAt: baseUpdatedAt, matterIdentity: sit.matterIdentity };
      const replyAnchor = ev.messageMeta?.replyToMessageId?.trim();
      const hasOpenAnchorPromise = Boolean(
        replyAnchor && sit.anchorPromises?.[replyAnchor]
        && (sit.anchorPromises[replyAnchor]!.completedAt ?? 0) < sit.anchorPromises[replyAnchor]!.promisedAt,
      );
      const hasPendingAnchor = Boolean(replyAnchor && (sit.incomingMessageIds?.includes(replyAnchor) || hasOpenAnchorPromise));
      const isDupPromise = Boolean(
        ev.id && (ev.id === sit.promiseEventId || Object.values(sit.anchorPromises ?? {}).some((p) => p.promiseEventId === ev.id)),
      );
      if (!opts.matches(syn, sit, ev)
          || (!hasPendingAnchor && !sit.incomingMessageIds?.length && !hasOpenSituationPromise(sit) && ev.occurredAt < (sit.repliedAt ?? 0))
          || isDupPromise) continue;
      const anchorOutcome = settleOutgoingAnchorsForSituation(sit, ev);
      if (!anchorOutcome.settledAll && !anchorOutcome.matchedAnchor) continue;
      sit.repliedAt = Math.max(sit.repliedAt ?? 0, ev.occurredAt);
      changed = true;
      const intent = classifyOutgoingReplyIntent(ev.body);
      applyOutgoingIntentToSituationAnchors(sit, ev, anchorOutcome, intent);
    }
    if (!changed) continue;
    if ((!sit.incomingMessageIds || sit.incomingMessageIds.length === 0) && !hasOpenSituationPromise(sit)) {
      sit.status = "resolved";
      sit.updatedAt = opts.ts;
    }
    doc.assistantRevision++;
    n++;
  }
  return n;
}

/**
 * Settles only the specified resolved incoming message anchors on an existing open situation/card.
 * Never deletes a card on `situationId` that still retains other unanswered anchors or open promises (MF-04/05).
 */
export function settleSituationAnchorsInDoc(
  doc: AssistantDurableState,
  opts: {
    situationId: string;
    sourceApp: string;
    matter?: AssistantMatterIdentity;
    settledMessageIds?: readonly string[];
    now: number;
  },
): AssistantItemView | boolean | null {
  ensureAssistantState(doc);
  const sit = doc.situations[opts.situationId];
  const item = doc.items.find((i) => i.situationId === opts.situationId && !isAssistantDecisionItem(i));
  const refMatter = item?.matterIdentity ?? sit?.matterIdentity;
  if (!isCompatibleAssistantAccount(item?.sourceApp ?? sit?.sourceApp ?? opts.sourceApp, opts.sourceApp, refMatter, opts.matter)) {
    return null;
  }
  const sitThread = refMatter?.threadId?.trim() ?? "";
  const inThread = opts.matter?.threadId?.trim() ?? "";
  if (sitThread !== inThread) return null;
  const settledSet = new Set((opts.settledMessageIds ?? []).filter(Boolean));
  let changed = false;
  if (sit?.anchorPromises && settledSet.size > 0) {
    for (const id of settledSet) {
      const p = sit.anchorPromises[id];
      if (p && (p.completedAt ?? 0) < p.promisedAt) {
        sit.anchorPromises[id] = { ...p, completedAt: Math.max(opts.now, p.promisedAt) };
        changed = true;
      }
    }
    if (changed) syncSituationPromiseRollup(sit);
  }
  if (sit?.incomingMessageIds?.length && settledSet.size > 0) {
    const remaining = sit.incomingMessageIds.filter((id) => !settledSet.has(id));
    if (remaining.length !== sit.incomingMessageIds.length) {
      const matched = sit.incomingMessageIds.find((id) => settledSet.has(id));
      applyOutgoingAnchorSettlement(sit, { remainingAnchors: remaining, matchedAnchor: matched }, item);
      changed = true;
    }
  }
  const hasRemainingAnchors = Boolean(sit?.incomingMessageIds && sit.incomingMessageIds.length > 0);
  const hasOpenPromise = hasOpenSituationPromise(sit);
  if (hasRemainingAnchors || hasOpenPromise) {
    if (!changed) return null;
    if (sit) sit.updatedAt = opts.now;
    if (item) { item.updatedAt = opts.now; item.revision++; }
    doc.assistantRevision++;
    return true;
  }
  if (item) return resolveAssistantItemInDoc(doc, (i) => i.id === item.id, opts.now);
  if (sit && sit.status === "open") {
    sit.status = "resolved";
    sit.updatedAt = opts.now;
    doc.assistantRevision++;
    return true;
  }
  return null;
}
function touchPending(item: AssistantItemView, state: "none" | "dispatched" | "unknown", now: number, err?: string) {
  const pa = item.pendingAction!;
  pa.executionState = state;
  if (state === "dispatched") {
    pa.dispatchedAt = now;
    delete pa.lastError;
  } else {
    if (state === "none") delete pa.dispatchedAt;
    if (err !== undefined) pa.lastError = err;
  }
  item.revision++;
  item.updatedAt = now;
}
export function reconcileDispatchedActionsInDoc(doc: AssistantDurableState, now: number): number {
  ensureAssistantState(doc);
  let count = 0;
  for (const item of doc.items) {
    if (item.pendingAction?.executionState !== "dispatched") continue;
    touchPending(item, "unknown", now, "服务重启期间状态未决，请核对目标应用后收起。");
    count++;
  }
  if (count) doc.assistantRevision++;
  return count;
}
export interface ClaimedPendingActionToken {
  itemId: string;
  claimedRevision: number;
  actionId: string;
  actionRevision?: number;
  payloadHash?: string;
}

function matchesClaimedAction(item: AssistantItemView, token: ClaimedPendingActionToken): boolean {
  const pa = item.pendingAction;
  if (!pa || item.id !== token.itemId) return false;
  if (item.revision !== token.claimedRevision) return false;
  if (pa.actionId !== token.actionId) return false;
  if (token.actionRevision !== undefined && pa.actionRevision !== token.actionRevision) return false;
  if (token.payloadHash !== undefined && (pa.payloadHash !== token.payloadHash || computePendingActionPayloadHash(pa) !== token.payloadHash)) return false;
  return true;
}

export function claimPendingActionInDoc(
  doc: AssistantDurableState,
  itemId: string,
  expectedRevision: number,
  now: number,
  expected?: { actionRevision?: number; payloadHash?: string },
): { pendingAction: AssistantPendingAction; token: ClaimedPendingActionToken } {
  ensureAssistantState(doc);
  const item = doc.items.find((c) => c.id === itemId);
  if (!item) throw new KuloHttpError(404, "assistant_item_not_found", "待确认事项已不存在。");
  if (item.revision !== expectedRevision) throw new KuloHttpError(409, "assistant_item_conflict", "提醒卡片已更新，请刷新重试。");
  if (!item.pendingAction) throw new KuloHttpError(400, "assistant_action_missing", "此卡片没有待确认动作。");
  const effectiveHash = computePendingActionPayloadHash(item.pendingAction);
  if (
    !Number.isSafeInteger(item.pendingAction.actionRevision) || (item.pendingAction.actionRevision ?? 0) < 1
    || item.pendingAction.payloadHash !== effectiveHash
    || (expected && (item.pendingAction.actionRevision !== expected.actionRevision || effectiveHash !== expected.payloadHash))
  ) {
    throw new KuloHttpError(409, "assistant_item_conflict", "待确认动作内容已变更，请刷新核对后重试。");
  }
  if (item.pendingAction.executionState === "dispatched") throw new KuloHttpError(409, "action_in_flight", "该动作正在执行中。");
  if (item.pendingAction.executionState === "unknown") throw new KuloHttpError(409, "action_outcome_unknown", "该动作结果未决，请核对后收起。");
  touchPending(item, "dispatched", now);
  const sit = doc.situations[item.situationId];
  if (sit) sit.lastItemRevision = Math.max(sit.lastItemRevision ?? 0, item.revision);
  doc.assistantRevision++;
  return {
    pendingAction: plainJson(item.pendingAction),
    token: {
      itemId: item.id,
      claimedRevision: item.revision,
      actionId: item.pendingAction.actionId,
      actionRevision: item.pendingAction.actionRevision,
      payloadHash: item.pendingAction.payloadHash,
    },
  };
}
export function updatePendingActionFailureInDoc(
  doc: AssistantDurableState,
  token: ClaimedPendingActionToken,
  state: "none" | "unknown",
  err: string,
  now: number,
): boolean {
  ensureAssistantState(doc);
  const item = doc.items.find((c) => matchesClaimedAction(c, token));
  if (!item?.pendingAction) return false;
  touchPending(item, state, now, err);
  const sit = doc.situations[item.situationId];
  if (sit) sit.lastItemRevision = Math.max(sit.lastItemRevision ?? 0, item.revision);
  doc.assistantRevision++;
  return true;
}
export function finalizePendingActionInDoc(doc: AssistantDurableState, token: ClaimedPendingActionToken, now: number): boolean {
  ensureAssistantState(doc);
  const idx = doc.items.findIndex((c) => matchesClaimedAction(c, token));
  if (idx < 0) return false;
  removeAt(doc, idx, "resolved", now);
  doc.assistantRevision++;
  return true;
}
/** Force-marks a residual mismatched in-flight confirmation card as `unknown` when settlement CAS fails. */
export function reconcilePendingActionConflictInDoc(
  doc: AssistantDurableState,
  token: ClaimedPendingActionToken,
  err: string,
  now: number,
): boolean {
  ensureAssistantState(doc);
  const item = doc.items.find((c) =>
    Boolean(c.pendingAction) && (c.id === token.itemId || c.pendingAction?.actionId === token.actionId));
  if (!item?.pendingAction) return false;
  touchPending(item, "unknown", now, err);
  const sit = doc.situations[item.situationId];
  if (sit) sit.lastItemRevision = Math.max(sit.lastItemRevision ?? 0, item.revision);
  doc.assistantRevision++;
  return true;
}
export const listEffectiveWatchRules = (rules: readonly AssistantWatchRule[] | undefined, now = Date.now()): AssistantWatchRule[] =>
  Array.isArray(rules) && rules.length
    ? rules.filter((r) => !r.plan?.cancelledAt).map((r) => plainJson(r.status === "active" && r.expiresAt !== undefined && now >= r.expiresAt ? { ...r, status: "expired" as AssistantWatchRuleStatus } : r)) : [];
export function createWatchRuleInDoc(
  doc: AssistantDurableState, draft: Omit<AssistantWatchRule, "id" | "status" | "createdAt" | "updatedAt">, now: number,
): AssistantWatchRule {
  ensureAssistantState(doc);
  const rules = Array.isArray(doc.watchRules) ? [...doc.watchRules] : [];
  for (const r of rules) if (r.status === "active" && r.expiresAt !== undefined && now >= r.expiresAt) Object.assign(r, { status: "expired", updatedAt: now });
  if (rules.filter((r) => !r.plan?.cancelledAt && (r.status === "active" || r.status === "paused")).length >= MAX_ASSISTANT_WATCH_RULES) throw new Error(`关注规则已达上限（${MAX_ASSISTANT_WATCH_RULES} 条）。`);
  while (rules.length >= MAX_ASSISTANT_WATCH_RULES) {
    const idx = rules.findLastIndex((r) => r.status === "triggered" || r.status === "expired" || r.plan?.cancelledAt);
    if (idx < 0) break;
    rules.splice(idx, 1);
  }
  const rule: AssistantWatchRule = { id: `watch-${randomUUID().replaceAll("-", "").slice(0, 8)}`, ...draft, status: "active", createdAt: now, updatedAt: now };
  rules.unshift(rule);
  doc.watchRules = rules;
  doc.revision++;
  return plainJson(rule);
}
export function updateWatchRuleInDoc(
  doc: AssistantDurableState, ruleId: string,
  patch: Partial<Pick<AssistantWatchRule, "label" | "mode" | "status" | "apps" | "senders" | "keywords" | "chatIds" | "condition" | "targetTopicId" | "expiresAt" | "plan">>, now: number,
): AssistantWatchRule | null {
  ensureAssistantState(doc);
  const t = Array.isArray(doc.watchRules) ? doc.watchRules.find((r) => r.id === ruleId) : undefined;
  if (!t || t.plan?.cancelledAt) return null;
  t.plan ??= { revision: 0 };
  const plan = t.plan;
  plan.revision++;
  delete plan.pausedUntil;
  if (patch.plan?.preferenceIds) plan.preferenceIds = [...patch.plan.preferenceIds];
  if (patch.status === "active") delete plan.pauseReason;
  if (patch.label !== undefined) t.label = patch.label;
  if (patch.mode !== undefined) t.mode = patch.mode;
  if (patch.status !== undefined) t.status = patch.status;
  for (const k of ["apps", "senders", "keywords", "chatIds"] as const) {
    if (!(k in patch)) continue;
    if (patch[k]?.length) t[k] = [...patch[k]!];
    else delete t[k];
  }
  for (const [k, ok] of [
    ["condition", Boolean(patch.condition)],
    ["targetTopicId", Boolean(patch.targetTopicId && patch.targetTopicId !== "root")],
    ["expiresAt", patch.expiresAt !== undefined],
  ] as const) {
    if (!(k in patch)) continue;
    if (ok) Object.assign(t, { [k]: patch[k] });
    else delete t[k];
  }
  t.updatedAt = now;
  doc.revision++;
  return plainJson(t);
}
export function deleteWatchRuleInDoc(doc: AssistantDurableState, ruleId: string): boolean {
  ensureAssistantState(doc);
  const idx = Array.isArray(doc.watchRules) ? doc.watchRules.findIndex((r) => r.id === ruleId) : -1;
  if (idx < 0) return false;
  doc.watchRules!.splice(idx, 1);
  doc.revision++;
  return true;
}
export function setQuietHoursInDoc(doc: AssistantDurableState, qh: AssistantQuietHours): AssistantQuietHours {
  ensureAssistantState(doc);
  doc.quietHours = plainJson(qh);
  doc.revision++;
  return plainJson(doc.quietHours);
}
export function recordWatchRulesTriggeredInDoc(doc: AssistantDurableState, ruleIds: readonly string[], now: number, situationId?: string): string[] {
  ensureAssistantState(doc);
  if (!Array.isArray(doc.watchRules) || !ruleIds.length) return [];
  const idSet = new Set(ruleIds), updated: string[] = [];
  for (const r of doc.watchRules) {
    if (!idSet.has(r.id) || r.status !== "active") continue;
    if (situationId) {
      r.plan ??= { revision: 1 };
      const plan = r.plan;
      plan.lastSituationId = situationId;
      delete plan.lastWake;
      delete plan.stopRequestedAt;
    }
    Object.assign(r, { lastTriggeredAt: now, triggerCount: (r.triggerCount ?? 0) + 1, updatedAt: now, ...(r.mode === "once" ? { status: "triggered" } : {}) });
    updated.push(r.id);
  }
  if (updated.length) doc.revision++;
  return updated;
}
export function recordSituationWokenInDoc(doc: AssistantDurableState, sitId: string, now: number, linkedTopicId?: string) {
  ensureAssistantState(doc);
  const s = doc.situations[sitId];
  if (!s) return;
  s.lastWokenAt = now;
  s.updatedAt = now;
  if (linkedTopicId && linkedTopicId !== "root") s.linkedTopicId = linkedTopicId;
}
