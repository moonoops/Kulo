import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import {
  defineDoc, UserEntry, type EntryId, type EntryRecord, type Harness, type JsonObject, type Tx,
} from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { AssistantDoc, type AssistantDurableState } from "./assistant-state.js";
import { KuloUserEntry } from "./chat-submissions.js";
import { KuloHttpError } from "./core/errors.js";
import { compact, isRecord } from "./core/validation.js";
import {
  classifyExplicitWorkTransferText, computeWorkTargetAuthEpoch, extractUserEntryPlainText,
  formatShortUtcHm, isAutomaticScheduleTurnEntry, scheduleAuthorityDenied, validateExplicitWorkTransfer,
  type CrossAgentWorkCaller, type KnownWorkTransferTarget, type WorkAuthorityGrant, type WorkTransferMode,
} from "./schedule-authority.js";
import { isActiveRootConversation, KuloStateDoc, type KuloDurableState } from "./state.js";
import {
  advanceCheckBackGenerationInDoc, applyGoalAuthorityGrantInDoc, CONTINUITY_BACKUP_RESTORE_PAUSE_REASON,
  ensureWorkContinuityState, isCheckBackBackupFrozen, isGoalBackupFrozen, normalizeContinuityTicketId,
  purgePendingWakesForCheckBackInMap, resolveGoalInContinuityDoc, resolveValidContinuityTopic,
  verifySettledTicketAuthorityForCheckBackInDocs, WorkContinuityDoc,
  type GoalRecord, type WorkContinuityDurableState,
} from "./work-continuity-doc.js";
import {
  directMemberOfTopic, isPermanentWakeInvalidationError, normalizeWorkTargetKey,
  resolveAgentActiveConversation, resolveMemberRecipientTopic,
} from "./work-handoff-parse.js";

export {
  directMemberOfTopic, isPermanentWakeInvalidationError, normalizeWorkTargetKey,
  resolveAgentActiveConversation, resolveMemberRecipientTopic,
};

export interface WorkMaintenanceLogEntry { id: string; key: string; summary: string; disposition: "record"; at: number }
export interface DeferredMailboxItem {
  id: string; revision: number; targetAgentId: string; conversationId: number;
  topicId: string; projectScope: string | null; fromAgentId: string; summary: string;
  targetKey?: string; generation?: number; authEpoch?: string; createdAt: number;
}
export interface DeferredMailboxConsumeToken { id: string; revision: number; projectScope: string | null }
export interface WorkOwnerWakeReceipt {
  id: string; key: string; ownerId: string; fromAgentId: string;
  priority: boolean; mode: "kulo_backstage" | "member_immediate" | "member_deferred"; at: number;
}
export interface MemberImmediateWakeInstruction {
  idempotencyKey?: string; key?: string; generation?: number;
  targetAgentId: string; conversationId: number; topicId: string; projectScope: string | null;
  fromAgentId: string; summary: string; priority: true; authEpoch: string;
  targetKey?: string; targetKind?: "ticket" | "goal" | "topic";
}
export interface KuloBackstageWakeEvent {
  idempotencyKey?: string; key: string; generation?: number;
  ownerId: "kulo"; fromAgentId: string; summary: string; priority: boolean; at: number;
  targetKey?: string; targetKind?: "ticket" | "goal" | "topic"; authEpoch?: string;
}
export interface PendingOwnerWakeRecord {
  idempotencyKey: string; receiptId: string; key: string; generation: number;
  mode: "kulo_backstage" | "member_immediate"; ownerId: string; fromAgentId: string;
  summary: string; priority: boolean; targetKey?: string; targetKind?: "ticket" | "goal" | "topic";
  topicId?: string; projectScope?: string | null; authEpoch?: string; backupFrozen?: boolean;
  wakeInstruction?: MemberImmediateWakeInstruction;
  backstageEvent?: KuloBackstageWakeEvent;
  status: "pending" | "dispatching" | "dispatched";
  dispatchLeaseId?: string; dispatchClaimedAt?: number;
  createdAt: number; dispatchedAt?: number;
}
export type PendingOwnerWake = PendingOwnerWakeRecord;
export interface WorkTransferIdempotencyReceipt {
  entryId: number; targetKind?: "ticket" | "goal" | "topic"; normalizedTargetKey: string; mode: WorkTransferMode;
  targetAgentId: string; grant: WorkAuthorityGrant; at: number;
}
export interface WorkHandoffDurableState {
  grants: Record<string, WorkAuthorityGrant>;
  grantRevisionSeq?: number;
  maintenanceLog: ReadonlyArray<WorkMaintenanceLogEntry>;
  deferredMailbox: Record<string, DeferredMailboxItem[]>;
  mailboxSeq?: number;
  wakeReceipts?: WorkOwnerWakeReceipt[];
  pendingWakes?: Record<string, PendingOwnerWakeRecord>;
  transferReceipts?: Record<string, WorkTransferIdempotencyReceipt>;
}

export const MAX_MAINTENANCE_LOG = 128;
export const MAX_DEFERRED_MAILBOX_PER_CONV = 8;
export const MAX_WAKE_RECEIPTS = 64;
const MAX_DISPATCHED_WAKES = 128;
const MAX_TRANSFER_RECEIPTS = 256;

export const WorkHandoffDoc = defineDoc<WorkHandoffDurableState & JsonObject>({
  kind: "kulo.work_handoff", version: 1, scope: "session",
  initial: () => ({ grants: {}, maintenanceLog: [], deferredMailbox: {} }) as unknown as WorkHandoffDurableState & JsonObject,
  checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 16,
});

export function ensureWorkHandoffState(doc: WorkHandoffDurableState): void {
  if (!isRecord(doc.grants)) doc.grants = {};
  if (!Array.isArray(doc.maintenanceLog)) doc.maintenanceLog = [];
  if (!isRecord(doc.deferredMailbox)) doc.deferredMailbox = {};
  if (doc.wakeReceipts !== undefined && !Array.isArray(doc.wakeReceipts)) delete doc.wakeReceipts;
  if (doc.pendingWakes !== undefined && !isRecord(doc.pendingWakes)) delete doc.pendingWakes;
  if (doc.transferReceipts !== undefined && !isRecord(doc.transferReceipts)) delete doc.transferReceipts;
}

export function isMaintenanceRecordDigested(doc: Readonly<WorkHandoffDurableState> | undefined, key: string): boolean {
  return Boolean(key && Array.isArray(doc?.maintenanceLog) && doc.maintenanceLog.some((e) => e.key === key));
}

export function lookupGrantAlias(
  doc: Readonly<WorkHandoffDurableState>, targetKey: string | undefined, kind?: "ticket" | "goal" | "topic",
): { key: string; grant: WorkAuthorityGrant } | undefined {
  if (!targetKey) return undefined;
  if (doc.grants[targetKey]) return { key: targetKey, grant: doc.grants[targetKey]! };
  const stripped = targetKey.replace(/^(?:ticket|goal|topic):/, "");
  const inferredKind = kind ?? (targetKey.startsWith("goal:") ? "goal" : targetKey.startsWith("ticket:") ? "ticket" : targetKey.startsWith("topic:") ? "topic" : undefined);
  for (const cand of [inferredKind ? `${inferredKind}:${stripped}` : "", stripped]) {
    if (cand && doc.grants[cand] && (!inferredKind || doc.grants[cand]!.kind === inferredKind)) return { key: cand, grant: doc.grants[cand]! };
  }
  return undefined;
}

const sameSupervisors = (a: readonly string[] | undefined, b: readonly string[] | undefined): boolean =>
  (a?.length ?? 0) === (b?.length ?? 0) && (a ?? []).every((s) => b?.includes(s));

function findVerifiedDirectOwnerTransferReceipt(
  doc: Readonly<Pick<WorkHandoffDurableState, "transferReceipts">> | undefined, g: Readonly<WorkAuthorityGrant>,
): WorkTransferIdempotencyReceipt | undefined {
  const expectedKind = g.kind, trimmedKey = g.targetKey.trim();
  const keyPrefix = /^(ticket|goal|topic):/.exec(trimmedKey)?.[1];
  if (keyPrefix && keyPrefix !== expectedKind) return undefined;
  const rawId = trimmedKey.replace(/^(?:ticket|goal|topic):/, "");
  if (!rawId) return undefined;
  const expectedKey = `${expectedKind}:${rawId}`, allReceipts = Object.values(doc?.transferReceipts ?? {});
  const expOwnerRev = g.ownerGrantRevision ?? g.revision;
  const hasLaterSupChain = g.ownerGrantRevision !== undefined && g.revision !== undefined && g.revision > g.ownerGrantRevision;
  const supStepVerified = !hasLaterSupChain || g.ownerSource === "self" || allReceipts.some((sr) =>
    Boolean(sr && sr.mode === "supervisor" && sr.normalizedTargetKey === expectedKey && sr.grant
      && sr.grant.kind === expectedKind && sr.grant.ownerId === g.ownerId && sr.grant.generation === g.generation
      && sr.grant.revision === g.revision && sr.grant.authEpoch === g.authEpoch && sameSupervisors(g.supervisors, sr.grant.supervisors)));
  if (!supStepVerified) return undefined;
  return allReceipts.find((r) => {
    if (!r || r.mode !== "owner" || r.targetAgentId !== g.ownerId) return false;
    const rKind = r.targetKind ?? r.grant?.kind ?? (/^(ticket|goal|topic):/.exec(r.normalizedTargetKey)?.[1] as "ticket" | "goal" | "topic" | undefined);
    if (rKind !== expectedKind || r.normalizedTargetKey !== expectedKey) return false;
    if (!r.grant || r.grant.kind !== expectedKind || r.grant.ownerId !== g.ownerId || r.grant.generation !== g.generation) return false;
    if (expOwnerRev !== undefined && r.grant.revision !== expOwnerRev) return false;
    return hasLaterSupChain || (r.grant.authEpoch === g.authEpoch && sameSupervisors(g.supervisors, r.grant.supervisors));
  });
}

export function hasDirectOwnerTransferReceipt(
  doc: Readonly<Pick<WorkHandoffDurableState, "transferReceipts">> | undefined, g: Readonly<WorkAuthorityGrant>,
): boolean {
  return Boolean(findVerifiedDirectOwnerTransferReceipt(doc, g));
}

export function isSelfOwnerTransferredGrant(
  g: Readonly<WorkAuthorityGrant> | undefined, doc?: Readonly<Pick<WorkHandoffDurableState, "transferReceipts">>,
): boolean {
  if (!g) return false;
  if (g.kind === "topic") return Boolean(g.ownerTransferred);
  if (g.ownerSource !== undefined) return g.ownerSource === "self";
  return Boolean(g.ownerTransferred && hasDirectOwnerTransferReceipt(doc, g));
}

export function isWorkGrantLiveInDocs(
  doc: Readonly<WorkHandoffDurableState>, state: Readonly<KuloDurableState>,
  asstDoc: Readonly<Pick<AssistantDurableState, "providerEpochs">> | undefined, g: Readonly<WorkAuthorityGrant> | undefined,
): boolean {
  if (!g || !g.authEpoch.startsWith("wa1:") || g.authEpoch !== computeWorkTargetAuthEpoch(state, asstDoc, g)) return false;
  if (g.kind !== "topic" && (g.ownerSource === "topic" || (g.ownerSource === undefined && g.ownerTransferred === true)) && !isSelfOwnerTransferredGrant(g, doc)) {
    const tid = g.topicId || "root", parent = lookupGrantAlias(doc, tid, "topic")?.grant;
    if (parent) {
      if (!parent.authEpoch.startsWith("wa1:") || parent.authEpoch !== computeWorkTargetAuthEpoch(state, asstDoc, parent)) return false;
      return g.ownerId === parent.ownerId;
    }
    const nativeOwner = tid === "root" ? "kulo" : directMemberOfTopic(state, tid);
    return Boolean(nativeOwner && g.ownerId === nativeOwner);
  }
  return true;
}

export function isGoalWorkAuthorityLiveInDocs(
  handoffDoc: Readonly<WorkHandoffDurableState> | undefined, stateDoc: Readonly<KuloDurableState>,
  asstDoc: Readonly<Pick<AssistantDurableState, "providerEpochs">> | undefined,
  goal: Readonly<Pick<GoalRecord, "id" | "topicId" | "conversationId" | "projectId" | "owner" | "supervisors" | "generation" | "authEpoch" | "status">> | undefined,
): boolean {
  if (!goal || goal.status === "cancelled" || !goal.authEpoch.startsWith("wa1:")) return false;
  const tp = goal.topicId === "root" ? stateDoc.topics?.root : stateDoc.topics?.[goal.topicId];
  if (tp && (tp.deletedAt !== undefined || tp.archived || tp.archivedFromRoot || Number(tp.conversationId) !== Number(goal.conversationId))) return false;
  if (goal.owner !== "kulo" && stateDoc.workspaceAgents && Object.keys(stateDoc.workspaceAgents).length > 0) {
    const ag = stateDoc.workspaceAgents[goal.owner], agTp = ag?.topicId ? stateDoc.topics?.[ag.topicId] : undefined;
    if (!ag || ag.enabled === false || (agTp && (agTp.deletedAt !== undefined || agTp.archived || agTp.archivedFromRoot))) return false;
  }
  const grant = handoffDoc ? lookupGrantAlias(handoffDoc, `goal:${goal.id}`, "goal")?.grant : undefined;
  const topicGrant = handoffDoc && goal.topicId ? lookupGrantAlias(handoffDoc, goal.topicId, "topic")?.grant : undefined;
  const goalLastRev = (goal as { lastGrantRevision?: number }).lastGrantRevision;
  if (grant && (!isWorkGrantLiveInDocs(handoffDoc!, stateDoc, asstDoc, grant) || grant.generation !== goal.generation || grant.ownerId !== goal.owner
      || grant.authEpoch !== goal.authEpoch || (goalLastRev !== undefined && grant.revision !== undefined && grant.revision !== goalLastRev))) return false;
  if (topicGrant && (!grant || !isSelfOwnerTransferredGrant(grant, handoffDoc!))) {
    const nativeOwner = goal.topicId === "root" ? "kulo" : directMemberOfTopic(stateDoc, goal.topicId);
    const topicTransferred = Boolean(topicGrant.ownerTransferred === true || (topicGrant.ownerTransferred === undefined
      && (topicGrant.generation > 1 || (nativeOwner !== undefined && topicGrant.ownerId !== nativeOwner) || (goal.topicId === "root" && topicGrant.ownerId !== "kulo"))));
    if (topicTransferred && (!isWorkGrantLiveInDocs(handoffDoc!, stateDoc, asstDoc, topicGrant) || goal.owner !== topicGrant.ownerId)) return false;
  }
  const sups = grant?.supervisors ?? goal.supervisors, gens = grant ? [goal.generation] : [...new Set([goal.generation, 1])];
  return gens.some((gen) => goal.authEpoch === computeWorkTargetAuthEpoch(stateDoc, asstDoc, {
    targetKey: grant?.targetKey ?? `goal:${goal.id}`, topicId: grant?.topicId ?? goal.topicId,
    projectId: grant?.projectId !== undefined ? grant.projectId : goal.projectId, ownerId: goal.owner, supervisors: sups, generation: gen,
  }));
}

const resolveGoalIfAllowed = (
  cont: WorkContinuityDurableState, targetKey: string | undefined, targetKind?: "ticket" | "goal" | "topic",
): GoalRecord | undefined =>
  targetKey && (!targetKind || targetKind === "goal") && !targetKey.startsWith("ticket:") && !targetKey.startsWith("topic:")
    ? resolveGoalInContinuityDoc(cont, targetKey)
    : undefined;

export function isOwnerWakeBackupFrozenInDocs(
  cont: Readonly<WorkContinuityDurableState> | undefined, st: Readonly<KuloDurableState> | undefined,
  doc: Readonly<WorkHandoffDurableState> | undefined,
  target: {
    idempotencyKey?: string; backupFrozen?: boolean; wakeKey?: string;
    targetKey?: string; targetKind?: "ticket" | "goal" | "topic"; topicId?: string; ownerId?: string; goal?: Readonly<GoalRecord>;
  },
): boolean {
  if (Boolean(target.backupFrozen) || Boolean(target.idempotencyKey && doc?.pendingWakes?.[target.idempotencyKey]?.backupFrozen)) return true;
  if (!cont) return false;
  const cbM = target.wakeKey ? /^checkback:(.+):([1-9]\d*)$/.exec(target.wakeKey) : null;
  const cb = cbM ? cont.checkBacks[cbM[1]!] : undefined;
  if (cb) return isCheckBackBackupFrozen(cont, cb, cont.goals[cb.goalId]);
  const goal = target.goal ?? resolveGoalIfAllowed(cont as WorkContinuityDurableState, target.targetKey, target.targetKind)
    ?? ((!target.targetKind || target.targetKind === "goal") ? resolveGoalIfAllowed(cont as WorkContinuityDurableState, target.wakeKey, target.targetKind) : undefined);
  if (goal) {
    if (goal.status === "cancelled") return false;
    if (goal.backupFrozen) return true;
    return goal.status === "active" ? false : isGoalBackupFrozen(cont, goal);
  }
  const tkId = (!target.targetKind || target.targetKind === "ticket") ? normalizeContinuityTicketId(target.targetKey) : undefined;
  if (tkId && Object.values(cont.goals).some((g) => g && g.status !== "cancelled" && normalizeContinuityTicketId(g.ticketId) === tkId && Boolean(g.backupFrozen))) return true;
  const gAlias = doc && target.targetKey ? lookupGrantAlias(doc, target.targetKey, target.targetKind)?.grant : undefined;
  const effTid = target.topicId ?? gAlias?.topicId ?? (tkId ? st?.tickets?.[tkId]?.originTopicId : undefined)
    ?? (target.targetKind === "topic" && target.targetKey ? target.targetKey.replace(/^topic:/, "") : undefined);
  if (effTid && Object.values(cont.goals).some((g) => g && g.status !== "cancelled" && g.topicId === effTid && Boolean(g.backupFrozen))) return true;
  if (!cont.backupRestoreFrozen) return false;
  const liveGoals = Object.values(cont.goals).filter((g) => Boolean(g && g.status !== "cancelled" && g.status !== "completed"));
  const anyUnconfirmed = liveGoals.some((g) => Boolean(g.backupFrozen))
    || Object.values(cont.checkBacks).some((x) => Boolean(x?.backupFrozen || x?.pauseReason === CONTINUITY_BACKUP_RESTORE_PAUSE_REASON));
  if (anyUnconfirmed) return true;
  if (liveGoals.some((g) => g.status === "active" && Boolean((g as { reconfirmedByEntryId?: unknown }).reconfirmedByEntryId))) return false;
  return liveGoals.length === 0 || liveGoals.some((g) => g.status === "paused");
}

export function findTicketWorkGrant(doc: Readonly<WorkHandoffDurableState>, ticket: Readonly<P.TicketRecord>): WorkAuthorityGrant | undefined {
  const ticketGrant = doc.grants[ticket.id] ?? doc.grants[`ticket:${ticket.id}`];
  const topicGrant = ticket.originTopicId ? (doc.grants[ticket.originTopicId] ?? doc.grants[`topic:${ticket.originTopicId}`]) : undefined;
  if (ticketGrant && !isSelfOwnerTransferredGrant(ticketGrant, doc)) {
    if (topicGrant && topicGrant.ownerTransferred && (!ticketGrant.ownerTransferred || ticketGrant.ownerId !== topicGrant.ownerId)) return topicGrant;
    if (ticketGrant.ownerTransferred && (!topicGrant || !topicGrant.ownerTransferred || topicGrant.ownerId !== ticketGrant.ownerId)) {
      return { ...ticketGrant, ownerSource: "topic", authEpoch: "wa1:invalid_inherited_owner" };
    }
  }
  return ticketGrant ?? topicGrant;
}

function isOwnerTransferredTicketGrant(state: Readonly<KuloDurableState>, ticket: Readonly<P.TicketRecord>, grant: Readonly<WorkAuthorityGrant>): boolean {
  if (grant.ownerTransferred !== undefined) return grant.ownerTransferred;
  const origTid = ticket.originTopicId ?? (ticket.originConversationId !== undefined ? state.conversationToTopic?.[String(ticket.originConversationId)] : undefined) ?? "root";
  const origDirect = origTid === "root" ? "kulo" : directMemberOfTopic(state, origTid);
  return grant.generation > 1 || (origDirect !== undefined && grant.ownerId !== origDirect);
}

export async function resolveTicketControlConversationInTx(
  tx: Pick<Tx, "doc">, state: Readonly<KuloDurableState>, ticket: Readonly<P.TicketRecord>,
): Promise<{ effectiveConversationId: number | undefined; transferredOwner: boolean; grant?: WorkAuthorityGrant; grantValid: boolean }> {
  const [handoffDoc, asstDoc] = await Promise.all([tx.doc(WorkHandoffDoc), tx.doc(AssistantDoc)]);
  ensureWorkHandoffState(handoffDoc);
  const grant = findTicketWorkGrant(handoffDoc, ticket);
  if (!grant) return { effectiveConversationId: ticket.originConversationId, transferredOwner: false, grantValid: false };
  const grantValid = isWorkGrantLiveInDocs(handoffDoc, state, asstDoc, grant);
  const ownerTransferred = isOwnerTransferredTicketGrant(state, ticket, grant);
  if (!ownerTransferred) return { effectiveConversationId: ticket.originConversationId, transferredOwner: false, grant, grantValid };
  if (!grantValid) return { effectiveConversationId: undefined, transferredOwner: true, grant, grantValid: false };
  return { effectiveConversationId: resolveAgentActiveConversation(state, grant.ownerId)?.conversationId, transferredOwner: true, grant, grantValid: true };
}

export function pruneTransferReceiptsInDoc(doc: WorkHandoffDurableState): void {
  const entries = doc.transferReceipts ? Object.entries(doc.transferReceipts) : [];
  if (entries.length <= MAX_TRANSFER_RECEIPTS) return;
  for (const g of Object.values(doc.grants ?? {})) {
    if (g && g.kind !== "topic" && g.ownerSource === undefined && g.ownerTransferred === true) {
      const r = findVerifiedDirectOwnerTransferReceipt(doc, g);
      if (r) { g.ownerSource = "self"; if (r.grant.revision !== undefined) g.ownerGrantRevision ??= r.grant.revision; }
    }
  }
  const latestGoal = new Map<string, [string, number]>();
  for (const [k, r] of entries) if (r?.normalizedTargetKey?.startsWith("goal:")) {
    const cur = latestGoal.get(r.normalizedTargetKey);
    if (!cur || r.at >= cur[1]) latestGoal.set(r.normalizedTargetKey, [k, r.at]);
  }
  const pinnedKeys = new Set<string>([...latestGoal.values()].map(([k]) => k));
  for (const g of Object.values(doc.grants ?? {})) if (g) {
    const gKey = normalizeWorkTargetKey(g.targetKey, g.kind).canonicalKey;
    for (const [k, r] of entries) if (r?.normalizedTargetKey === gKey && r.grant?.ownerId === g.ownerId && r.grant?.generation === g.generation) pinnedKeys.add(k);
  }
  entries
    .sort((a, b) => Number(pinnedKeys.has(a[0])) - Number(pinnedKeys.has(b[0])) || Number(a[1].normalizedTargetKey.startsWith("goal:")) - Number(b[1].normalizedTargetKey.startsWith("goal:")) || a[1].at - b[1].at)
    .slice(0, entries.length - MAX_TRANSFER_RECEIPTS).forEach(([k]) => delete doc.transferReceipts![k]);
}

export function prunePendingWakesInDoc(doc: WorkHandoffDurableState): void {
  const dispatched = doc.pendingWakes ? Object.values(doc.pendingWakes).filter((w) => w.status === "dispatched") : [];
  if (dispatched.length > MAX_DISPATCHED_WAKES) {
    dispatched.sort((a, b) => (a.dispatchedAt ?? a.createdAt) - (b.dispatchedAt ?? b.createdAt))
      .slice(0, dispatched.length - MAX_DISPATCHED_WAKES).forEach((w) => delete doc.pendingWakes![w.idempotencyKey]);
  }
}

const activeInProcessLeaseIds = new Set<string>();
const activeInProcessWakePromises = new Map<string, Promise<"dispatched" | "cancelled" | "undispatched">>();

export async function confirmOwnerWakeDispatchedInTx(
  tx: Tx, idempotencyKey: string, now = Date.now(), expectedLeaseId?: string,
): Promise<boolean> {
  const doc = await tx.doc(WorkHandoffDoc);
  ensureWorkHandoffState(doc);
  const rec = doc.pendingWakes?.[idempotencyKey];
  if (!rec) return false;
  if (rec.status === "dispatched") return true;
  if (expectedLeaseId && rec.dispatchLeaseId && rec.dispatchLeaseId !== expectedLeaseId) return false;
  rec.status = "dispatched"; rec.dispatchedAt = now;
  delete rec.dispatchLeaseId; delete rec.dispatchClaimedAt;
  prunePendingWakesInDoc(doc);
  return true;
}

export async function releaseOwnerWakeDispatchLeaseInTx(tx: Tx, idempotencyKey: string, leaseId: string): Promise<boolean> {
  const doc = await tx.doc(WorkHandoffDoc);
  ensureWorkHandoffState(doc);
  const rec = doc.pendingWakes?.[idempotencyKey];
  if (!rec || rec.status !== "dispatching" || rec.dispatchLeaseId !== leaseId) return false;
  rec.status = "pending"; delete rec.dispatchLeaseId; delete rec.dispatchClaimedAt;
  return true;
}

export type ClaimPendingOwnerWakeResult =
  | { outcome: "claimed"; leaseId: string; record: PendingOwnerWakeRecord }
  | { outcome: "already_dispatched"; record: PendingOwnerWakeRecord }
  | { outcome: "in_flight"; leaseId: string; record: PendingOwnerWakeRecord }
  | { outcome: "frozen"; record: PendingOwnerWakeRecord }
  | { outcome: "cancelled" }
  | { outcome: "missing" };

function matchesReconfirmedSameOwnerGoalEpoch(
  st: Readonly<KuloDurableState>, asst: Readonly<AssistantDurableState> | undefined,
  goal: Readonly<GoalRecord>, grant: Readonly<WorkAuthorityGrant> | undefined,
  expectedAuthEpoch: string, wakeGen?: number,
): boolean {
  if ((goal as { reconfirmedByEntryId?: unknown }).reconfirmedByEntryId === undefined) return false;
  const candGens = [...new Set([wakeGen, 1].filter((v): v is number => typeof v === "number" && v > 0 && v <= goal.generation))];
  return candGens.some((gen) => expectedAuthEpoch === computeWorkTargetAuthEpoch(st, asst, {
    targetKey: grant?.targetKey ?? `goal:${goal.id}`, topicId: grant?.topicId ?? goal.topicId,
    projectId: grant?.projectId !== undefined ? grant.projectId : goal.projectId,
    ownerId: goal.owner, supervisors: grant?.supervisors ?? goal.supervisors, generation: gen,
  }));
}

export function validateAndVoidPendingWakeInDocs(
  doc: WorkHandoffDurableState, st: Readonly<KuloDurableState>,
  asst: Readonly<AssistantDurableState> | undefined, cont: WorkContinuityDurableState,
  guard: {
    idempotencyKey?: string; ownerId: string; wakeKey?: string;
    targetKey?: string; targetKind?: "ticket" | "goal" | "topic";
    topicId?: string; conversationId?: number; authEpoch?: string; generation?: number;
  },
  now: number,
): boolean {
  if (isOwnerWakeBackupFrozenInDocs(cont, st, doc, guard)) return false;
  const cbMatch = guard.wakeKey ? /^checkback:(.+):([1-9]\d*)$/.exec(guard.wakeKey) : null;
  const cbId = cbMatch?.[1], claimedGen = cbMatch ? Number(cbMatch[2]) : undefined;
  const cb = cbId ? cont.checkBacks[cbId] : undefined;
  const voidWake = (reason?: string): false => {
    if (guard.idempotencyKey && doc.pendingWakes) delete doc.pendingWakes[guard.idempotencyKey];
    if (cbId) {
      if (cb && cb.status === "claimed" && cb.generation === claimedGen
          && (!cb.pendingExecution || cb.pendingExecution.claimedGeneration === claimedGen)) {
        cb.status = "cancelled";
        if (reason) cb.lastOutcome = reason;
        delete cb.pendingExecution; delete cb.pauseReason; delete cb.pausedUntil;
        advanceCheckBackGenerationInDoc(cont, cb);
        cb.revision++; cb.updatedAt = now; cont.revision++;
      }
      purgePendingWakesForCheckBackInMap(doc.pendingWakes, cbId, claimedGen);
    }
    return false;
  };
  if (cbMatch) {
    if (!cb || cb.status !== "claimed" || cb.generation !== claimedGen
        || (cb.pendingExecution !== undefined && cb.pendingExecution.claimedGeneration !== claimedGen)) return voidWake();
    const parentGoal = cont.goals[cb.goalId];
    const rootDead = cb.topicId === "root" && Boolean(st.topics?.root && (st.topics.root.deletedAt !== undefined || st.topics.root.archived));
    if (rootDead || !resolveValidContinuityTopic(st, cb.topicId, cb.conversationId) || parentGoal?.status === "cancelled") return voidWake();
    if (parentGoal && ((cb.goalGeneration !== undefined && cb.goalGeneration !== parentGoal.generation)
        || (cb.goalAuthEpoch !== undefined && cb.goalAuthEpoch !== parentGoal.authEpoch)
        || !isGoalWorkAuthorityLiveInDocs(doc, st, asst, parentGoal))) return voidWake("stale_goal_generation");
    const delivTid = guard.topicId ?? (guard.ownerId === "kulo" ? "root" : (st.workspaceAgents?.[guard.ownerId]?.topicId ?? cb.topicId));
    const delivCid = guard.conversationId ?? st.topics?.[delivTid]?.conversationId ?? cb.conversationId;
    const tkAuth = verifySettledTicketAuthorityForCheckBackInDocs({
      stateDoc: st, asstDoc: asst, grants: doc.grants,
      cb: { ...cb, topicId: delivTid, conversationId: delivCid }, parentGoal,
      receiptTicketId: cb.pendingExecution?.receiptTicketId, receiptRunEpoch: cb.pendingExecution?.receiptRunEpoch,
    });
    if (!tkAuth.ok) return voidWake(tkAuth.reason);
    const gTid = normalizeContinuityTicketId(parentGoal?.ticketId);
    if (gTid) {
      const gTk = st.tickets?.[gTid];
      if (!gTk && Object.keys(st.tickets ?? {}).length > 0) return voidWake("ticket_unauthorized");
      if (gTk && parentGoal?.ticketRunEpoch !== undefined && gTk.runEpoch !== parentGoal.ticketRunEpoch) return voidWake("stale_ticket_epoch");
    }
  }
  if (guard.ownerId !== "kulo") {
    const ag = st.workspaceAgents?.[guard.ownerId], tid = guard.topicId ?? ag?.topicId;
    const tp = tid && tid !== "root" ? st.topics?.[tid] : undefined;
    const mappedTid = tp ? st.conversationToTopic?.[String(tp.conversationId)] : undefined;
    if (!ag || ag.enabled === false || !tp || tp.deletedAt !== undefined || tp.archived || tp.archivedFromRoot
        || (mappedTid !== undefined && mappedTid !== tp.id)
        || (guard.conversationId !== undefined && Number(tp.conversationId) !== Number(guard.conversationId))
        || (tp.collaboration && !tp.collaboration.members.includes(guard.ownerId))) return voidWake("stale_goal_generation");
  }
  if (guard.targetKey) {
    const g = lookupGrantAlias(doc, guard.targetKey, guard.targetKind)?.grant;
    const goal = resolveGoalIfAllowed(cont, guard.targetKey, guard.targetKind);
    const reconfirmedGoalOk = Boolean(goal && guard.authEpoch && matchesReconfirmedSameOwnerGoalEpoch(st, asst, goal, g, guard.authEpoch, guard.generation));
    if (g && ((g.ownerId !== guard.ownerId && !g.supervisors.includes(guard.ownerId))
        || (guard.authEpoch && g.authEpoch !== guard.authEpoch && !reconfirmedGoalOk)
        || !isWorkGrantLiveInDocs(doc, st, asst, g))) return voidWake("stale_goal_generation");
    if (goal) {
      if ((goal.owner !== guard.ownerId && !goal.supervisors.includes(guard.ownerId))
          || (guard.authEpoch && goal.authEpoch !== guard.authEpoch && !reconfirmedGoalOk)
          || !isGoalWorkAuthorityLiveInDocs(doc, st, asst, goal)) {
        return voidWake("stale_goal_generation");
      }
    }
  }
  return true;
}

export async function claimPendingOwnerWakeDispatchInTx(
  tx: Tx, idempotencyKey: string, opts: { leaseId: string; now: number },
): Promise<ClaimPendingOwnerWakeResult> {
  const [doc, st, asst, cont] = await Promise.all([
    tx.doc(WorkHandoffDoc), tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(WorkContinuityDoc),
  ]);
  ensureWorkHandoffState(doc); ensureWorkContinuityState(cont);
  const cur = doc.pendingWakes?.[idempotencyKey];
  if (!cur) return { outcome: "missing" };
  if (cur.status === "dispatched") return { outcome: "already_dispatched", record: JSON.parse(JSON.stringify(cur)) as PendingOwnerWakeRecord };
  if (isOwnerWakeBackupFrozenInDocs(cont, st, doc, {
    idempotencyKey, backupFrozen: cur.backupFrozen, wakeKey: cur.key,
    targetKey: cur.targetKey, targetKind: cur.targetKind, topicId: cur.topicId, ownerId: cur.ownerId,
  })) {
    cur.status = "pending"; delete cur.dispatchLeaseId; delete cur.dispatchClaimedAt;
    return { outcome: "frozen", record: JSON.parse(JSON.stringify(cur)) as PendingOwnerWakeRecord };
  }
  if (!validateAndVoidPendingWakeInDocs(doc, st, asst, cont, {
    idempotencyKey, ownerId: cur.ownerId, wakeKey: cur.key, targetKey: cur.targetKey, targetKind: cur.targetKind,
    topicId: cur.topicId, conversationId: cur.wakeInstruction?.conversationId, authEpoch: cur.authEpoch, generation: cur.generation,
  }, opts.now)) return { outcome: "cancelled" };
  const liveGoal = resolveGoalIfAllowed(cont, cur.targetKey, cur.targetKind);
  if (liveGoal && cur.authEpoch && cur.authEpoch !== liveGoal.authEpoch) {
    cur.authEpoch = liveGoal.authEpoch;
    if (cur.backstageEvent) cur.backstageEvent.authEpoch = liveGoal.authEpoch;
    if (cur.wakeInstruction) cur.wakeInstruction.authEpoch = liveGoal.authEpoch;
  }
  if (cur.status === "dispatching" && cur.dispatchLeaseId && activeInProcessLeaseIds.has(cur.dispatchLeaseId)) {
    return { outcome: "in_flight", leaseId: cur.dispatchLeaseId, record: JSON.parse(JSON.stringify(cur)) as PendingOwnerWakeRecord };
  }
  cur.status = "dispatching"; cur.dispatchLeaseId = opts.leaseId; cur.dispatchClaimedAt = opts.now;
  return { outcome: "claimed", leaseId: opts.leaseId, record: JSON.parse(JSON.stringify(cur)) as PendingOwnerWakeRecord };
}

export function purgeRevokedDeferredMailboxInDoc(doc: WorkHandoffDurableState, grant: Readonly<WorkAuthorityGrant>): void {
  const normGrantKey = normalizeWorkTargetKey(grant.targetKey, grant.kind).canonicalKey;
  for (const [ck, items] of Object.entries(doc.deferredMailbox)) {
    if (!Array.isArray(items) || !items.length) continue;
    const next = items.filter((item) => {
      const matches = (item.targetKey && normalizeWorkTargetKey(item.targetKey, grant.kind).canonicalKey === normGrantKey)
        || (grant.kind === "topic" && item.topicId === grant.topicId);
      if (!matches) return true;
      if (grant.ownerId !== item.targetAgentId && !grant.supervisors.includes(item.targetAgentId)) return false;
      if (item.generation !== undefined && item.generation > 0 && item.generation !== grant.generation) return false;
      return !item.authEpoch || item.authEpoch === grant.authEpoch;
    });
    if (next.length) doc.deferredMailbox[ck] = next; else delete doc.deferredMailbox[ck];
  }
}

export interface DeferredMailboxLiveContext {
  state?: Readonly<KuloDurableState>; assistantDoc?: Readonly<Pick<AssistantDurableState, "providerEpochs">>; continuityDoc?: Readonly<WorkContinuityDurableState>;
}

export function selectPendingDeferredMailbox(
  doc: Readonly<WorkHandoffDurableState> | undefined, conversationId: number, currentProjectScope: string | null | undefined,
  redact: (t: string) => string, targetAgentId?: string, live?: DeferredMailboxLiveContext,
): { ids: string[]; tokens: DeferredMailboxConsumeToken[]; items: DeferredMailboxItem[]; block: string } {
  const list = doc?.deferredMailbox?.[String(conversationId)];
  if (!Array.isArray(list) || !list.length) return { ids: [], tokens: [], items: [], block: "" };
  const expectedScope = currentProjectScope ?? null, effectiveTarget = targetAgentId?.trim() || "kulo";
  const hasTopics = Boolean(live?.state && Object.keys(live.state.topics ?? {}).length > 0);
  const expectedMappedTid = hasTopics
    ? (live!.state!.conversationToTopic?.[String(conversationId)] ?? (isActiveRootConversation(conversationId, live!.state) ? "root" : undefined))
    : undefined;
  if (hasTopics) {
    const tp = expectedMappedTid ? live!.state!.topics?.[expectedMappedTid] : undefined;
    if (!expectedMappedTid || !tp || tp.deletedAt !== undefined || tp.archived || tp.archivedFromRoot || Number(tp.conversationId) !== Number(conversationId)) {
      return { ids: [], tokens: [], items: [], block: "" };
    }
    if (effectiveTarget !== "kulo" && (expectedMappedTid === "root" || isActiveRootConversation(conversationId, live!.state)
        || live!.state!.workspaceAgents?.[effectiveTarget]?.enabled === false || (tp.collaboration && !tp.collaboration.members.includes(effectiveTarget)))) {
      return { ids: [], tokens: [], items: [], block: "" };
    }
  }
  const matching = list.filter((item) => {
    if (Number(item.conversationId) !== Number(conversationId) || (expectedMappedTid !== undefined && item.topicId !== expectedMappedTid)) return false;
    if ((item.projectScope ?? null) !== expectedScope || item.targetAgentId !== effectiveTarget) return false;
    if (live?.continuityDoc && isOwnerWakeBackupFrozenInDocs(live.continuityDoc, live.state, doc, {
      targetKey: item.targetKey, topicId: item.topicId, ownerId: effectiveTarget,
    })) return false;
    const g = doc ? ((item.targetKey ? lookupGrantAlias(doc, item.targetKey)?.grant : undefined) ?? lookupGrantAlias(doc, item.topicId, "topic")?.grant) : undefined;
    if (g) {
      if (g.ownerId !== effectiveTarget && !g.supervisors.includes(effectiveTarget)) return false;
      if ((item.generation !== undefined && item.generation > 0 && g.generation !== item.generation) || (item.authEpoch && g.authEpoch !== item.authEpoch)) return false;
      if (live?.state && !isWorkGrantLiveInDocs(doc!, live.state, live.assistantDoc, g)) return false;
    }
    if (live?.continuityDoc && item.targetKey) {
      const goal = resolveGoalIfAllowed(live.continuityDoc as WorkContinuityDurableState, item.targetKey);
      if (goal) {
        if (goal.status === "cancelled" || (goal.owner !== effectiveTarget && !goal.supervisors.includes(effectiveTarget))) return false;
        if ((item.generation !== undefined && item.generation > 0 && goal.generation !== item.generation) || (item.authEpoch && goal.authEpoch !== item.authEpoch)) return false;
        if (live.state && !isGoalWorkAuthorityLiveInDocs(doc, live.state, live.assistantDoc, goal)) return false;
      }
    }
    return true;
  });
  if (!matching.length) return { ids: [], tokens: [], items: [], block: "" };
  const lines = matching.map((item) => `- [${formatShortUtcHm(item.createdAt)} | from=${P.redactSensitiveText(redact(item.fromAgentId)).trim() || "peer"}] ${P.redactSecrets(P.redactSensitiveText(redact(item.summary))).trim()}`);
  return {
    ids: matching.map((m) => m.id), tokens: matching.map((m) => ({ id: m.id, revision: m.revision, projectScope: m.projectScope ?? null })), items: matching,
    block: `<kulo_deferred_updates>\n以下为成员间暂存的异步状态同步（仅在相关时自然参考，严禁就收到本同步反向发送回执或触发回执乒乓，勿复述内部标记）：\n${lines.join("\n")}\n</kulo_deferred_updates>`,
  };
}

export async function consumeDeferredMailboxInTx(
  tx: Tx, conversationId: number, tokens: readonly DeferredMailboxConsumeToken[],
): Promise<number> {
  if (!tokens.length) return 0;
  const tokenMap = new Map(tokens.map((tok) => [tok.id, tok]));
  const doc = await tx.doc(WorkHandoffDoc); ensureWorkHandoffState(doc);
  const ck = String(conversationId), prev = doc.deferredMailbox[ck];
  if (!prev?.length) return 0;
  const next = prev.filter((item) => {
    const tok = tokenMap.get(item.id);
    return !tok || !(item.revision === tok.revision && (item.projectScope ?? null) === tok.projectScope);
  });
  if (next.length) doc.deferredMailbox[ck] = next; else delete doc.deferredMailbox[ck];
  return prev.length - next.length;
}

export async function getWorkAuthorityGrantInTx(tx: Pick<Tx, "doc">, targetKey: string): Promise<WorkAuthorityGrant | undefined> {
  const doc = await tx.doc(WorkHandoffDoc); ensureWorkHandoffState(doc);
  const g = lookupGrantAlias(doc, targetKey)?.grant;
  return g ? { ...g, supervisors: [...g.supervisors] } : undefined;
}

export function registerOrReusePendingWakeInDoc(
  doc: WorkHandoffDurableState, seed: Omit<PendingOwnerWakeRecord, "status">,
): { alreadyDispatched: boolean; wakeReceipt: WorkOwnerWakeReceipt; record: PendingOwnerWakeRecord } {
  doc.pendingWakes ??= {};
  const existing = doc.pendingWakes[seed.idempotencyKey];
  const wakeReceipt: WorkOwnerWakeReceipt = {
    id: existing?.receiptId ?? seed.receiptId, key: seed.key, ownerId: seed.ownerId,
    fromAgentId: seed.fromAgentId, priority: seed.priority, mode: seed.mode, at: existing?.createdAt ?? seed.createdAt,
  };
  if (existing) return { alreadyDispatched: existing.status === "dispatched", wakeReceipt, record: existing };
  doc.wakeReceipts = [...(doc.wakeReceipts ?? []), wakeReceipt].slice(-MAX_WAKE_RECEIPTS);
  const record: PendingOwnerWakeRecord = compact({ ...seed, status: "pending" as const });
  doc.pendingWakes[seed.idempotencyKey] = record;
  return { alreadyDispatched: false, wakeReceipt, record };
}

export type OwnerWakeCallbackResult = boolean | void | Promise<boolean | void>;
export interface OwnerWakeExecutors {
  onKuloBackstageWake?: (event: KuloBackstageWakeEvent) => OwnerWakeCallbackResult;
  onMemberImmediateWake?: (instruction: MemberImmediateWakeInstruction) => OwnerWakeCallbackResult;
  now?: () => number;
}

export async function dispatchPendingOwnerWakeWithLease(
  harness: Harness, idempotencyKey: string, executors: OwnerWakeExecutors, ctx: Context = BG,
): Promise<{ outcome: "dispatched" | "already_dispatched" | "cancelled" | "undispatched"; record?: PendingOwnerWakeRecord }> {
  const existingFlight = activeInProcessWakePromises.get(idempotencyKey);
  if (existingFlight) {
    const joined = await existingFlight, snap = await harness.snapshot(WorkHandoffDoc, ctx), rec = snap?.pendingWakes?.[idempotencyKey];
    if (joined === "dispatched" || rec?.status === "dispatched") return { outcome: "already_dispatched", record: rec };
    return { outcome: joined === "cancelled" ? "cancelled" : "undispatched", record: rec };
  }
  const preRec = (await harness.snapshot(WorkHandoffDoc, ctx))?.pendingWakes?.[idempotencyKey];
  if (!preRec) return { outcome: "cancelled" };
  if (preRec.status === "dispatched") return { outcome: "already_dispatched", record: preRec };
  if ((preRec.mode === "kulo_backstage" && !executors.onKuloBackstageWake)
      || (preRec.mode === "member_immediate" && (!executors.onMemberImmediateWake || !preRec.wakeInstruction))) {
    return { outcome: "undispatched", record: preRec };
  }
  const leaseId = randomUUID();
  activeInProcessLeaseIds.add(leaseId);
  let resolveFlight!: (v: "dispatched" | "cancelled" | "undispatched") => void;
  const flightPromise = new Promise<"dispatched" | "cancelled" | "undispatched">((r) => { resolveFlight = r; });
  activeInProcessWakePromises.set(idempotencyKey, flightPromise);
  try {
    const claim = await harness.commit((tx) => claimPendingOwnerWakeDispatchInTx(tx, idempotencyKey, { leaseId, now: executors.now?.() ?? Date.now() }), ctx);
    if (claim.outcome === "already_dispatched") { resolveFlight("dispatched"); return { outcome: "already_dispatched", record: claim.record }; }
    if (claim.outcome === "cancelled" || claim.outcome === "missing") { resolveFlight("cancelled"); return { outcome: "cancelled" }; }
    if (claim.outcome === "in_flight" || claim.outcome === "frozen") { resolveFlight("undispatched"); return { outcome: "undispatched", record: claim.record }; }

    const rec = claim.record;
    try {
      let cbRes: boolean | void = false;
      const execAt = executors.now?.() ?? Date.now();
      if (rec.mode === "kulo_backstage" && executors.onKuloBackstageWake) {
        const payload: KuloBackstageWakeEvent = rec.backstageEvent
          ? { ...rec.backstageEvent, idempotencyKey: rec.backstageEvent.idempotencyKey ?? rec.idempotencyKey, key: rec.backstageEvent.key || rec.key, generation: rec.backstageEvent.generation ?? rec.generation }
          : compact({ idempotencyKey: rec.idempotencyKey, key: rec.key, generation: rec.generation, ownerId: "kulo" as const, fromAgentId: rec.fromAgentId, summary: rec.summary, priority: rec.priority, targetKey: rec.targetKey, targetKind: rec.targetKind, authEpoch: rec.authEpoch, at: rec.createdAt || execAt });
        cbRes = await executors.onKuloBackstageWake(payload);
      } else if (rec.mode === "member_immediate" && rec.wakeInstruction && executors.onMemberImmediateWake) {
        cbRes = await executors.onMemberImmediateWake({
          ...rec.wakeInstruction, idempotencyKey: rec.wakeInstruction.idempotencyKey ?? rec.idempotencyKey, key: rec.wakeInstruction.key ?? rec.key,
          generation: rec.wakeInstruction.generation ?? rec.generation, targetKey: rec.wakeInstruction.targetKey ?? rec.targetKey, targetKind: rec.wakeInstruction.targetKind ?? rec.targetKind,
        });
      }
      if (cbRes === false) {
        const stillExists = await harness.commit(async (tx) => {
          await releaseOwnerWakeDispatchLeaseInTx(tx, idempotencyKey, leaseId);
          return Boolean((await tx.doc(WorkHandoffDoc)).pendingWakes?.[idempotencyKey]);
        }, ctx).catch(() => true);
        if (!stillExists) { resolveFlight("cancelled"); return { outcome: "cancelled" }; }
        resolveFlight("undispatched"); return { outcome: "undispatched", record: rec };
      }
      const confirmAt = executors.now?.() ?? Date.now();
      if (!(await harness.commit((tx) => confirmOwnerWakeDispatchedInTx(tx, idempotencyKey, confirmAt, leaseId), ctx))) {
        resolveFlight("undispatched"); return { outcome: "undispatched", record: rec };
      }
      resolveFlight("dispatched");
      return { outcome: "dispatched", record: { ...rec, status: "dispatched", dispatchedAt: confirmAt } };
    } catch (err) {
      if (isPermanentWakeInvalidationError(err)) {
        await harness.commit(async (tx) => {
          const [d, cont] = await Promise.all([tx.doc(WorkHandoffDoc), tx.doc(WorkContinuityDoc)]);
          ensureWorkHandoffState(d); ensureWorkContinuityState(cont);
          delete d.pendingWakes?.[idempotencyKey];
          const cbm = /^checkback:(.+):([1-9]\d*)$/.exec(rec.key), cb = cbm ? cont.checkBacks[cbm[1]!] : undefined;
          if (cb && cbm && cb.status === "claimed" && cb.generation === Number(cbm[2])) {
            cb.status = "cancelled"; delete cb.pendingExecution; advanceCheckBackGenerationInDoc(cont, cb);
            purgePendingWakesForCheckBackInMap(d.pendingWakes, cb.id, Number(cbm[2]));
            cb.revision++; cb.updatedAt = executors.now?.() ?? Date.now(); cont.revision++;
          }
        }, ctx).catch(() => {});
        resolveFlight("cancelled");
      } else {
        await harness.commit((tx) => releaseOwnerWakeDispatchLeaseInTx(tx, idempotencyKey, leaseId), ctx).catch(() => {});
        resolveFlight("undispatched");
      }
      throw err;
    }
  } finally {
    activeInProcessLeaseIds.delete(leaseId);
    if (activeInProcessWakePromises.get(idempotencyKey) === flightPromise) activeInProcessWakePromises.delete(idempotencyKey);
  }
}

export interface ReconcilePendingOwnerWakesResult { dispatched: string[]; cancelled: string[]; remaining: string[] }

export async function reconcilePendingOwnerWakes(
  harness: Harness, executors: OwnerWakeExecutors, ctx: Context = BG,
): Promise<ReconcilePendingOwnerWakesResult> {
  const snap = await harness.snapshot(WorkHandoffDoc, ctx).catch(() => undefined);
  const candidates = Object.values(snap?.pendingWakes ?? {})
    .filter((w): w is PendingOwnerWakeRecord => Boolean(w && (w.status === "pending" || w.status === "dispatching")))
    .sort((a, b) => a.createdAt - b.createdAt);
  const dispatched: string[] = [], cancelled: string[] = [], remaining: string[] = [];
  for (const w of candidates) {
    try {
      const hasExec = w.mode === "kulo_backstage" ? Boolean(executors.onKuloBackstageWake) : Boolean(executors.onMemberImmediateWake && w.wakeInstruction);
      if (!hasExec) {
        const check = await harness.commit(async (tx) => {
          const probe = await claimPendingOwnerWakeDispatchInTx(tx, w.idempotencyKey, { leaseId: "probe", now: executors.now?.() ?? Date.now() });
          if (probe.outcome === "claimed") await releaseOwnerWakeDispatchLeaseInTx(tx, w.idempotencyKey, "probe");
          return probe.outcome;
        }, ctx);
        if (check === "cancelled") cancelled.push(w.idempotencyKey);
        else if (check !== "already_dispatched" && check !== "missing") remaining.push(w.idempotencyKey);
        continue;
      }
      const res = await dispatchPendingOwnerWakeWithLease(harness, w.idempotencyKey, executors, ctx);
      if (res.outcome === "dispatched") dispatched.push(w.idempotencyKey);
      else if (res.outcome === "cancelled") cancelled.push(w.idempotencyKey);
      else if (res.outcome === "undispatched") remaining.push(w.idempotencyKey);
    } catch (err) {
      if (isPermanentWakeInvalidationError(err)) cancelled.push(w.idempotencyKey); else remaining.push(w.idempotencyKey);
    }
  }
  return { dispatched, cancelled, remaining };
}

export interface TransferWorkAuthorityInput {
  caller: CrossAgentWorkCaller; targetKey: string; kind: "ticket" | "goal" | "topic"; topicId: string;
  projectId?: string | null; initialOwnerId?: string; mode: WorkTransferMode; targetAgentId: string;
  userText?: string; grantedByEntryId?: number; now?: number;
}

export async function transferWorkAuthorityInTx(tx: Tx, input: TransferWorkAuthorityInput): Promise<WorkAuthorityGrant> {
  const [doc, stateDoc, asstDoc, continuityDoc] = await Promise.all([
    tx.doc(WorkHandoffDoc), tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(WorkContinuityDoc),
  ]);
  ensureWorkHandoffState(doc); ensureWorkContinuityState(continuityDoc);
  if (!Number.isSafeInteger(input.grantedByEntryId) || (input.grantedByEntryId ?? 0) <= 0) {
    throw scheduleAuthorityDenied("显式工作移交必须绑定真实前台用户消息条目（grantedByEntryId）。");
  }
  const entry = await tx.entry(input.grantedByEntryId as EntryId);
  if (!entry || Number(entry.conversationId) !== input.caller.conversationId || !(KuloUserEntry.is(entry) || UserEntry.is(entry)) || isAutomaticScheduleTurnEntry(entry)) {
    throw scheduleAuthorityDenied("工作移交关联的消息条目不存在、跨会话或并非真实用户消息。");
  }
  const entryText = extractUserEntryPlainText(entry).trim();
  if (!entryText) throw scheduleAuthorityDenied("工作移交关联的用户消息内容为空，无法核验明确移交意图。");
  if (input.userText !== undefined && classifyExplicitWorkTransferText(input.userText) !== classifyExplicitWorkTransferText(entryText)) {
    throw scheduleAuthorityDenied("传入的用户移交文本与真实消息条目内容不一致。");
  }
  const norm = normalizeWorkTargetKey(input.targetKey, input.kind), cleanTarget = input.targetAgentId.trim(), entryReceiptKey = String(input.grantedByEntryId);
  const priorReceipt = doc.transferReceipts?.[entryReceiptKey] ?? Object.values(doc.transferReceipts ?? {}).find((r) => r.entryId === input.grantedByEntryId);
  if (priorReceipt) {
    if (priorReceipt.normalizedTargetKey !== norm.canonicalKey || priorReceipt.mode !== input.mode || priorReceipt.targetAgentId !== cleanTarget) {
      throw scheduleAuthorityDenied("同一条用户消息凭据已绑定特定目标、接收成员与权限档位，严禁串授他单或冲突复用。");
    }
    return JSON.parse(JSON.stringify(priorReceipt.grant)) as WorkAuthorityGrant;
  }

  let authTopicId = input.topicId, authProjectId = input.projectId, authOwnerId = input.initialOwnerId;
  const existingGoal = input.kind === "goal" ? resolveGoalInContinuityDoc(continuityDoc, input.targetKey) : undefined;
  if (input.kind === "ticket") {
    const ticket = stateDoc.tickets?.[norm.strippedId];
    if (!ticket || ticket.status === "closed") throw scheduleAuthorityDenied("移交目标工单不存在或已关闭。");
    authTopicId = ticket.originTopicId ?? (ticket.originConversationId !== undefined ? stateDoc.conversationToTopic?.[String(ticket.originConversationId)] : undefined) ?? "root";
    if (authProjectId === undefined) authProjectId = ticket.projectId;
    const originTp = authTopicId === "root" ? stateDoc.topics?.root : stateDoc.topics?.[authTopicId], directOwner = directMemberOfTopic(stateDoc, authTopicId);
    authOwnerId ??= authTopicId === "root" ? "kulo" : originTp?.collaboration?.kind === "topic"
      ? (ticket.memberExecution?.authorId ?? originTp.collaboration.adminId ?? "kulo") : (directOwner ?? ticket.memberExecution?.memberId ?? "kulo");
  } else if (input.kind === "goal") {
    if (!existingGoal || existingGoal.status === "cancelled") throw scheduleAuthorityDenied("移交目标 Goal 不存在或已取消。");
    authTopicId = existingGoal.topicId;
    if (authProjectId === undefined) authProjectId = existingGoal.projectId;
    authOwnerId ??= existingGoal.owner;
  } else {
    const rawTid = norm.strippedId || input.topicId, tp = rawTid === "root" ? stateDoc.topics?.root : stateDoc.topics?.[rawTid];
    if (!tp || tp.deletedAt !== undefined || tp.archived || tp.archivedFromRoot) throw scheduleAuthorityDenied("移交目标会话不存在或已归档。");
    authTopicId = rawTid;
    if (authProjectId === undefined) authProjectId = tp.projectId;
    authOwnerId ??= directMemberOfTopic(stateDoc, rawTid) ?? "kulo";
  }

  const prevMatch = lookupGrantAlias(doc, input.targetKey, input.kind), prev = prevMatch?.grant;
  const hasSelfOwner = isSelfOwnerTransferredGrant(prev, doc);
  const parentTopicGrant = input.kind !== "topic" ? lookupGrantAlias(doc, authTopicId, "topic")?.grant : undefined;
  const parentDirect = authTopicId === "root" ? "kulo" : directMemberOfTopic(stateDoc, authTopicId);
  const parentOwnerTransferred = Boolean(parentTopicGrant && (parentTopicGrant.ownerTransferred === true || (parentTopicGrant.ownerTransferred === undefined
    && (parentTopicGrant.generation > 1 || (parentDirect !== undefined && parentTopicGrant.ownerId !== parentDirect) || (authTopicId === "root" && parentTopicGrant.ownerId !== "kulo")))));
  const prevEpochLive = Boolean(prev && prev.authEpoch.startsWith("wa1:") && prev.authEpoch === computeWorkTargetAuthEpoch(stateDoc, asstDoc, prev));
  const parentValid = isWorkGrantLiveInDocs(doc, stateDoc, asstDoc, parentTopicGrant);
  const prevValid = prevEpochLive && (hasSelfOwner || !prev?.ownerTransferred || Boolean(parentTopicGrant && parentOwnerTransferred && parentValid));

  if (input.mode === "supervisor") {
    if (prev && !prevValid) throw new KuloHttpError(409, "stale_owner_grant", "当前工作的控制权或监督授权因主脑切换或会话变更已失效，禁止借新增 supervisor 重签复活旧 owner，请先重新确认负责人。");
    if (!hasSelfOwner && parentTopicGrant && parentOwnerTransferred && !parentValid) throw new KuloHttpError(409, "stale_owner_grant", "父话题已移交负责人的控制权因主脑切换或会话变更已失效，禁止借子任务新增 supervisor 复活或回退控制权，请先重新确认负责人。");
    if (!prev && !parentOwnerTransferred && existingGoal && !isGoalWorkAuthorityLiveInDocs(doc, stateDoc, asstDoc, existingGoal)) {
      throw new KuloHttpError(409, "stale_owner_grant", "当前 Goal 负责人的授权指纹已失效，禁止借新增 supervisor 复活失效负责人，请先重新确认负责人。");
    }
  }

  const inheritedParent = !hasSelfOwner && parentTopicGrant && parentValid && parentOwnerTransferred ? parentTopicGrant : undefined;
  if (inheritedParent) authOwnerId = inheritedParent.ownerId;
  const effSeedOwner = inheritedParent ? inheritedParent.ownerId : (prev?.ownerId ?? authOwnerId ?? "kulo");
  const effSeedSups = inheritedParent
    ? [...new Set([...(prev?.supervisors ?? []), ...(existingGoal?.supervisors ?? []), ...inheritedParent.supervisors])].filter((s) => s && s !== effSeedOwner)
    : (prev?.supervisors ?? (existingGoal ? [...existingGoal.supervisors] : undefined));
  const effSeedGen = inheritedParent
    ? ((existingGoal && existingGoal.owner !== effSeedOwner) ? Math.max(prev?.generation ?? 0, existingGoal.generation + 1, inheritedParent.generation)
        : (prev && prev.ownerId !== effSeedOwner) ? Math.max((prev.generation ?? 0) + 1, inheritedParent.generation)
          : Math.max(prev?.generation ?? 0, existingGoal?.generation ?? 0, inheritedParent.generation, 1))
    : (Math.max(prev?.generation ?? 0, existingGoal?.generation ?? 0) || undefined);
  const seedTargetKey = prev?.targetKey ?? input.targetKey, seedTopicId = prev?.topicId ?? authTopicId;
  const seedProjId = prev?.projectId !== undefined ? prev.projectId : authProjectId;
  const seedGrant: Partial<WorkAuthorityGrant> | undefined = prev || existingGoal || inheritedParent ? {
    ...(prev ?? {}), targetKey: seedTargetKey, kind: prev?.kind ?? input.kind, topicId: seedTopicId, projectId: seedProjId,
    ownerId: effSeedOwner, supervisors: effSeedSups, generation: effSeedGen, revision: prev?.revision,
    authEpoch: inheritedParent
      ? computeWorkTargetAuthEpoch(stateDoc, asstDoc, { targetKey: seedTargetKey, topicId: seedTopicId, projectId: seedProjId, ownerId: effSeedOwner, supervisors: effSeedSups, generation: effSeedGen ?? 1 })
      : prev?.authEpoch,
    ownerTransferred: inheritedParent ? true : prev?.ownerTransferred,
    ownerSource: inheritedParent ? "topic" : (hasSelfOwner ? "self" : prev?.ownerSource),
    ownerGrantRevision: inheritedParent ? inheritedParent.revision : (prev?.ownerGrantRevision ?? (hasSelfOwner ? prev?.revision : undefined)),
  } : undefined;

  const knownTargets: KnownWorkTransferTarget[] = [
    ...Object.values(stateDoc.tickets ?? {}).filter((tk): tk is P.TicketRecord => Boolean(tk && tk.status !== "closed")).map((tk) => {
      const tid = tk.originTopicId ?? (tk.originConversationId !== undefined ? stateDoc.conversationToTopic?.[String(tk.originConversationId)] : undefined) ?? "root";
      return { kind: "ticket" as const, id: tk.id, topicId: tid, ownerId: tk.memberExecution?.memberId ?? directMemberOfTopic(stateDoc, tid), title: tk.title, secondaryText: tk.goal };
    }),
    ...Object.values(continuityDoc.goals).filter((g) => Boolean(g && g.status !== "cancelled")).map((g) => ({
      kind: "goal" as const, id: g.id, topicId: g.topicId, ownerId: g.owner, title: g.assistantDistillation,
    })),
    ...Object.values(stateDoc.topics ?? {}).filter((tp): tp is P.TopicSummary => Boolean(tp && tp.deletedAt === undefined && !tp.archived && !tp.archivedFromRoot)).map((tp) => ({
      kind: "topic" as const, id: tp.id, topicId: tp.id, ownerId: tp.id === "root" ? "kulo" : directMemberOfTopic(stateDoc, tp.id), title: tp.title,
    })),
  ];

  let nextGrantRevision = Math.max(
    doc.grantRevisionSeq ?? 0, prev?.revision ?? 0, parentTopicGrant?.revision ?? 0,
    existingGoal?.lastGrantRevision ?? 0, existingGoal ? (continuityDoc.goalGrantRevisionHighWater?.[existingGoal.id] ?? 0) : 0,
  ) + 1;
  const next = validateExplicitWorkTransfer(stateDoc, input.caller, seedGrant, input.mode, cleanTarget, {
    userText: entryText, targetKey: input.targetKey, kind: input.kind, topicId: authTopicId, projectId: authProjectId, ownerId: authOwnerId,
    ownerSource: inheritedParent ? "topic" : undefined, ownerGrantRevision: inheritedParent ? inheritedParent.revision : undefined,
    grantedByEntryId: input.grantedByEntryId, revision: nextGrantRevision, now: input.now, assistantDoc: asstDoc, knownTargetIds: Object.keys(continuityDoc.goals), knownTargets,
  });
  if ((next.kind === "goal" || existingGoal) && !applyGoalAuthorityGrantInDoc(continuityDoc, next, next.updatedAt, { pendingWakes: doc.pendingWakes })) {
    throw new KuloHttpError(409, "goal_authority_sync_failed", "Goal 授权同步失败（代次或修订号冲突），已回滚整个移交事务。");
  }
  const cascaded: Array<[string, WorkAuthorityGrant]> = [];
  if (next.kind === "topic" && input.mode === "owner") {
    for (const [gk, cg] of Object.entries(doc.grants)) {
      if (!cg || cg.kind === "topic" || cg.topicId !== authTopicId || isSelfOwnerTransferredGrant(cg, doc)) continue;
      const cGoal = cg.kind === "goal" ? resolveGoalInContinuityDoc(continuityDoc, cg.targetKey) : undefined;
      const gHighGen = cGoal ? (continuityDoc.goalGenerationHighWater?.[cGoal.id] ?? 0) : 0;
      const gHighRev = cGoal ? Math.max(cGoal.lastGrantRevision ?? 0, continuityDoc.goalGrantRevisionHighWater?.[cGoal.id] ?? 0) : 0;
      const cSups = cg.supervisors.filter((s) => s && s !== next.ownerId);
      const cGen = cGoal
        ? (cGoal.owner !== next.ownerId ? Math.max(cg.generation + 1, cGoal.generation + 1, gHighGen + 1, next.generation) : Math.max(cg.generation, cGoal.generation, gHighGen, next.generation))
        : (cg.ownerId !== next.ownerId ? Math.max(cg.generation + 1, next.generation) : Math.max(cg.generation, next.generation));
      const cRev = (nextGrantRevision = Math.max(nextGrantRevision, gHighRev) + 1);
      const updatedChild: WorkAuthorityGrant = {
        ...cg, ownerId: next.ownerId, supervisors: cSups, generation: cGen, revision: cRev,
        ownerTransferred: true, ownerSource: "topic", ownerGrantRevision: next.revision, updatedAt: next.updatedAt,
        authEpoch: computeWorkTargetAuthEpoch(stateDoc, asstDoc, { targetKey: cg.targetKey, topicId: cg.topicId, projectId: cg.projectId, ownerId: next.ownerId, supervisors: cSups, generation: cGen }),
      };
      if (cGoal && !applyGoalAuthorityGrantInDoc(continuityDoc, updatedChild, next.updatedAt, { pendingWakes: doc.pendingWakes })) {
        throw new KuloHttpError(409, "goal_authority_sync_failed", "子 Goal 授权级联同步失败，已回滚整个移交事务。");
      }
      cascaded.push([gk, updatedChild]);
    }
  }
  doc.grantRevisionSeq = nextGrantRevision;
  if (prevMatch && prevMatch.key !== next.targetKey) delete doc.grants[prevMatch.key];
  doc.grants[next.targetKey] = next;
  for (const [gk, updatedChild] of cascaded) { doc.grants[gk] = updatedChild; purgeRevokedDeferredMailboxInDoc(doc, updatedChild); }
  doc.transferReceipts ??= {};
  doc.transferReceipts[entryReceiptKey] = {
    entryId: input.grantedByEntryId!, targetKind: next.kind, normalizedTargetKey: norm.canonicalKey, mode: input.mode,
    targetAgentId: cleanTarget, grant: { ...next, supervisors: [...next.supervisors] }, at: next.updatedAt,
  };
  pruneTransferReceiptsInDoc(doc); purgeRevokedDeferredMailboxInDoc(doc, next);
  return next;
}

export const transferWorkAuthority = (harness: Harness, input: TransferWorkAuthorityInput, ctx: Context = BG): Promise<WorkAuthorityGrant> =>
  harness.commit((tx) => transferWorkAuthorityInTx(tx, input), ctx);

export const consumeDeferredMailbox = (
  harness: Harness, conversationId: number, tokens: readonly DeferredMailboxConsumeToken[], ctx: Context = BG,
): Promise<number> => (tokens.length ? harness.commit((tx) => consumeDeferredMailboxInTx(tx, conversationId, tokens), ctx) : Promise.resolve(0));
