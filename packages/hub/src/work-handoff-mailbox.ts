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
  isAutomaticScheduleTurnEntry, isNaturalForegroundUserTurnEntries, resolveScheduleCallerFromState,
  scheduleAuthorityDenied, validateExplicitWorkTransfer,
  type CrossAgentWorkCaller, type KnownWorkTransferTarget, type WorkAuthorityGrant, type WorkTransferMode,
} from "./schedule-authority.js";
import { isActiveRootConversation, KuloStateDoc, type KuloDurableState } from "./state.js";
import {
  applyGoalAuthorityGrantInDoc, ensureWorkContinuityState, resolveGoalInContinuityDoc,
  WorkContinuityDoc, type WorkContinuityDurableState,
} from "./work-continuity-doc.js";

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
  topicId?: string; projectScope?: string | null; authEpoch?: string;
  wakeInstruction?: MemberImmediateWakeInstruction;
  backstageEvent?: KuloBackstageWakeEvent;
  status: "pending" | "dispatching" | "dispatched";
  dispatchLeaseId?: string; dispatchClaimedAt?: number;
  createdAt: number; dispatchedAt?: number;
}
export interface WorkTransferIdempotencyReceipt {
  entryId: number; normalizedTargetKey: string; mode: WorkTransferMode;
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

export function normalizeWorkTargetKey(
  targetKey: string, kind: "ticket" | "goal" | "topic",
): { strippedId: string; canonicalKey: string } {
  const trimmed = targetKey.trim();
  const strippedId = trimmed.replace(/^(?:ticket|goal|topic):/, "");
  return { strippedId, canonicalKey: `${kind}:${strippedId}` };
}

export function lookupGrantAlias(
  doc: Readonly<WorkHandoffDurableState>, targetKey: string | undefined, kind?: "ticket" | "goal" | "topic",
): { key: string; grant: WorkAuthorityGrant } | undefined {
  if (!targetKey) return undefined;
  if (doc.grants[targetKey]) return { key: targetKey, grant: doc.grants[targetKey]! };
  const stripped = targetKey.replace(/^(?:ticket|goal|topic):/, "");
  const inferredKind = kind ?? (
    targetKey.startsWith("goal:") ? "goal"
      : targetKey.startsWith("ticket:") ? "ticket"
        : targetKey.startsWith("topic:") ? "topic" : undefined
  );
  for (const cand of [inferredKind ? `${inferredKind}:${stripped}` : "", stripped]) {
    if (cand && doc.grants[cand] && (!inferredKind || doc.grants[cand]!.kind === inferredKind)) {
      return { key: cand, grant: doc.grants[cand]! };
    }
  }
  return undefined;
}

export function findTicketWorkGrant(
  doc: Readonly<WorkHandoffDurableState>, ticket: Readonly<P.TicketRecord>,
): WorkAuthorityGrant | undefined {
  const ticketGrant = doc.grants[ticket.id] ?? doc.grants[`ticket:${ticket.id}`];
  const topicGrant = ticket.originTopicId ? (doc.grants[ticket.originTopicId] ?? doc.grants[`topic:${ticket.originTopicId}`]) : undefined;
  if (ticketGrant && topicGrant && !ticketGrant.ownerTransferred && topicGrant.ownerTransferred
      && (topicGrant.revision ?? 0) > (ticketGrant.revision ?? 0)) {
    return topicGrant;
  }
  return ticketGrant ?? topicGrant;
}

export function resolveAgentActiveConversation(
  state: Readonly<KuloDurableState> | undefined, agentId: string,
): { topicId: string; conversationId: number } | undefined {
  if (agentId === "kulo") {
    const root = state?.topics?.root;
    if (!root || root.deletedAt !== undefined || root.archived) return undefined;
    return { topicId: "root", conversationId: root.conversationId };
  }
  const agent = state?.workspaceAgents?.[agentId];
  if (!agent || agent.enabled === false || !agent.topicId) return undefined;
  const tp = state.topics?.[agent.topicId];
  if (!tp || tp.deletedAt !== undefined || tp.archived || tp.archivedFromRoot) return undefined;
  return { topicId: tp.id, conversationId: tp.conversationId };
}

function isOwnerTransferredTicketGrant(
  state: Readonly<KuloDurableState>,
  ticket: Readonly<P.TicketRecord>,
  grant: Readonly<WorkAuthorityGrant>,
): boolean {
  if (grant.ownerTransferred !== undefined) return grant.ownerTransferred;
  const origTid = ticket.originTopicId
    ?? (ticket.originConversationId !== undefined ? state.conversationToTopic?.[String(ticket.originConversationId)] : undefined)
    ?? "root";
  const origDirect = origTid === "root" ? "kulo" : directMemberOfTopic(state, origTid);
  return grant.generation > 1 || (origDirect !== undefined && grant.ownerId !== origDirect);
}

export async function resolveTicketControlConversationInTx(
  tx: Pick<Tx, "doc">,
  state: Readonly<KuloDurableState>,
  ticket: Readonly<P.TicketRecord>,
): Promise<{
  effectiveConversationId: number | undefined;
  transferredOwner: boolean;
  grant?: WorkAuthorityGrant;
  grantValid: boolean;
}> {
  const [handoffDoc, asstDoc] = await Promise.all([tx.doc(WorkHandoffDoc), tx.doc(AssistantDoc)]);
  ensureWorkHandoffState(handoffDoc);
  const grant = findTicketWorkGrant(handoffDoc, ticket);
  if (!grant) {
    return { effectiveConversationId: ticket.originConversationId, transferredOwner: false, grantValid: false };
  }
  const grantValid = Boolean(
    grant.authEpoch.startsWith("wa1:")
    && grant.authEpoch === computeWorkTargetAuthEpoch(state, asstDoc, grant),
  );
  const ownerTransferred = isOwnerTransferredTicketGrant(state, ticket, grant);
  // MF-05: `"supervisor"` ("帮我盯") NEVER changes the controlling conversation of the ticket.
  if (!ownerTransferred) {
    return { effectiveConversationId: ticket.originConversationId, transferredOwner: false, grant, grantValid };
  }
  // MF-05 Fail-Closed: once `"owner"` was transferred, an expired/drifted grant MUST NEVER fall back to the old conversation.
  if (!grantValid) {
    return { effectiveConversationId: undefined, transferredOwner: true, grant, grantValid: false };
  }
  const ownerConv = resolveAgentActiveConversation(state, grant.ownerId);
  if (!ownerConv) {
    return { effectiveConversationId: undefined, transferredOwner: true, grant, grantValid: true };
  }
  return {
    effectiveConversationId: ownerConv.conversationId,
    transferredOwner: true,
    grant,
    grantValid: true,
  };
}

export function pruneTransferReceiptsInDoc(doc: WorkHandoffDurableState): void {
  if (!doc.transferReceipts) return;
  const entries = Object.entries(doc.transferReceipts);
  if (entries.length <= MAX_TRANSFER_RECEIPTS) return;
  entries
    .sort((a, b) => a[1].at - b[1].at)
    .slice(0, entries.length - MAX_TRANSFER_RECEIPTS)
    .forEach(([k]) => delete doc.transferReceipts![k]);
}

export function prunePendingWakesInDoc(doc: WorkHandoffDurableState): void {
  if (!doc.pendingWakes) return;
  const dispatched = Object.values(doc.pendingWakes).filter((w) => w.status === "dispatched");
  if (dispatched.length <= MAX_DISPATCHED_WAKES) return;
  dispatched
    .sort((a, b) => (a.dispatchedAt ?? a.createdAt) - (b.dispatchedAt ?? b.createdAt))
    .slice(0, dispatched.length - MAX_DISPATCHED_WAKES)
    .forEach((w) => delete doc.pendingWakes![w.idempotencyKey]);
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
  rec.status = "dispatched";
  rec.dispatchedAt = now;
  delete rec.dispatchLeaseId;
  delete rec.dispatchClaimedAt;
  prunePendingWakesInDoc(doc);
  return true;
}

export async function releaseOwnerWakeDispatchLeaseInTx(
  tx: Tx, idempotencyKey: string, leaseId: string,
): Promise<boolean> {
  const doc = await tx.doc(WorkHandoffDoc);
  ensureWorkHandoffState(doc);
  const rec = doc.pendingWakes?.[idempotencyKey];
  if (!rec || rec.status !== "dispatching" || rec.dispatchLeaseId !== leaseId) return false;
  rec.status = "pending";
  delete rec.dispatchLeaseId;
  delete rec.dispatchClaimedAt;
  return true;
}

export type ClaimPendingOwnerWakeResult =
  | { outcome: "claimed"; leaseId: string; record: PendingOwnerWakeRecord }
  | { outcome: "already_dispatched"; record: PendingOwnerWakeRecord }
  | { outcome: "in_flight"; leaseId: string; record: PendingOwnerWakeRecord }
  | { outcome: "cancelled" }
  | { outcome: "missing" };

export async function claimPendingOwnerWakeDispatchInTx(
  tx: Tx,
  idempotencyKey: string,
  opts: { leaseId: string; now: number },
): Promise<ClaimPendingOwnerWakeResult> {
  const [doc, st, asst, cont] = await Promise.all([
    tx.doc(WorkHandoffDoc), tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(WorkContinuityDoc),
  ]);
  ensureWorkHandoffState(doc); ensureWorkContinuityState(cont);
  const cur = doc.pendingWakes?.[idempotencyKey];
  if (!cur) return { outcome: "missing" };
  if (cur.status === "dispatched") {
    return { outcome: "already_dispatched", record: JSON.parse(JSON.stringify(cur)) as PendingOwnerWakeRecord };
  }
  const cbMatch = /^checkback:(.+):([1-9]\d*)$/.exec(cur.key);
  if (cbMatch) {
    const cb = cont.checkBacks[cbMatch[1]!], claimedGen = Number(cbMatch[2]);
    if (!cb || cb.status !== "claimed" || cb.generation !== claimedGen
        || (cb.pendingExecution !== undefined && cb.pendingExecution.claimedGeneration !== claimedGen)) {
      delete doc.pendingWakes![idempotencyKey];
      return { outcome: "cancelled" };
    }
  }
  if (cur.ownerId !== "kulo") {
    const ag = st.workspaceAgents?.[cur.ownerId];
    const tid = cur.topicId ?? ag?.topicId;
    const tp = tid && tid !== "root" ? st.topics?.[tid] : undefined;
    const mappedTid = tp ? st.conversationToTopic?.[String(tp.conversationId)] : undefined;
    if (!ag || ag.enabled === false || !tp || tp.deletedAt !== undefined || tp.archived || tp.archivedFromRoot
        || (mappedTid !== undefined && mappedTid !== tp.id)
        || (cur.wakeInstruction?.conversationId !== undefined && Number(tp.conversationId) !== Number(cur.wakeInstruction.conversationId))
        || (tp.collaboration && !tp.collaboration.members.includes(cur.ownerId))) {
      delete doc.pendingWakes![idempotencyKey];
      return { outcome: "cancelled" };
    }
  }
  if (cur.targetKey) {
    const g = lookupGrantAlias(doc, cur.targetKey, cur.targetKind)?.grant;
    const goal = resolveGoalInContinuityDoc(cont, cur.targetKey);
    if (g && ((g.ownerId !== cur.ownerId && !g.supervisors.includes(cur.ownerId))
        || (cur.authEpoch && g.authEpoch !== cur.authEpoch)
        || g.authEpoch !== computeWorkTargetAuthEpoch(st, asst, g))) {
      delete doc.pendingWakes![idempotencyKey];
      return { outcome: "cancelled" };
    }
    if (goal) {
      const liveGoalEpoch = computeWorkTargetAuthEpoch(st, asst, {
        targetKey: g?.targetKey ?? `goal:${goal.id}`, topicId: g?.topicId ?? goal.topicId,
        projectId: g?.projectId ?? goal.projectId, ownerId: g?.ownerId ?? goal.owner,
        supervisors: g?.supervisors ?? goal.supervisors, generation: g?.generation ?? goal.generation,
      });
      if (goal.status === "cancelled"
          || (goal.owner !== cur.ownerId && !goal.supervisors.includes(cur.ownerId))
          || (cur.authEpoch && goal.authEpoch !== cur.authEpoch)
          || (!g && goal.authEpoch !== liveGoalEpoch)) {
        delete doc.pendingWakes![idempotencyKey];
        return { outcome: "cancelled" };
      }
    }
  }
  if (cur.status === "dispatching" && cur.dispatchLeaseId && activeInProcessLeaseIds.has(cur.dispatchLeaseId)) {
    return { outcome: "in_flight", leaseId: cur.dispatchLeaseId, record: JSON.parse(JSON.stringify(cur)) as PendingOwnerWakeRecord };
  }
  cur.status = "dispatching";
  cur.dispatchLeaseId = opts.leaseId;
  cur.dispatchClaimedAt = opts.now;
  return { outcome: "claimed", leaseId: opts.leaseId, record: JSON.parse(JSON.stringify(cur)) as PendingOwnerWakeRecord };
}

export function purgeRevokedDeferredMailboxInDoc(
  doc: WorkHandoffDurableState, grant: Readonly<WorkAuthorityGrant>,
): void {
  const normGrantKey = normalizeWorkTargetKey(grant.targetKey, grant.kind).canonicalKey;
  for (const [ck, items] of Object.entries(doc.deferredMailbox)) {
    if (!Array.isArray(items) || !items.length) continue;
    const next = items.filter((item) => {
      const matchesTarget = (item.targetKey && normalizeWorkTargetKey(item.targetKey, grant.kind).canonicalKey === normGrantKey)
        || (grant.kind === "topic" && item.topicId === grant.topicId);
      if (!matchesTarget) return true;
      const stillAuthorized = grant.ownerId === item.targetAgentId || grant.supervisors.includes(item.targetAgentId);
      if (!stillAuthorized) return false;
      if (item.generation !== undefined && item.generation > 0 && item.generation !== grant.generation) return false;
      if (item.authEpoch && item.authEpoch !== grant.authEpoch) return false;
      return true;
    });
    if (next.length) doc.deferredMailbox[ck] = next;
    else delete doc.deferredMailbox[ck];
  }
}

function formatTimeShort(ts?: number): string {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return "已记录";
  const d = new Date(ts);
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
}

export interface DeferredMailboxLiveContext {
  state?: Readonly<KuloDurableState>;
  assistantDoc?: Readonly<Pick<AssistantDurableState, "providerEpochs">>;
  continuityDoc?: Readonly<WorkContinuityDurableState>;
}

export function selectPendingDeferredMailbox(
  doc: Readonly<WorkHandoffDurableState> | undefined,
  conversationId: number,
  currentProjectScope: string | null | undefined,
  redact: (t: string) => string,
  targetAgentId?: string,
  live?: DeferredMailboxLiveContext,
): { ids: string[]; tokens: DeferredMailboxConsumeToken[]; items: DeferredMailboxItem[]; block: string } {
  const list = doc?.deferredMailbox?.[String(conversationId)];
  if (!Array.isArray(list) || !list.length) return { ids: [], tokens: [], items: [], block: "" };
  const expectedScope = currentProjectScope ?? null;
  const effectiveTarget = targetAgentId?.trim() || "kulo";
  if (live?.state && Object.keys(live.state.topics ?? {}).length > 0) {
    const mappedTid = live.state.conversationToTopic?.[String(conversationId)]
      ?? (isActiveRootConversation(conversationId, live.state) ? "root" : undefined);
    const tp = mappedTid ? live.state.topics?.[mappedTid] : undefined;
    if (!mappedTid || !tp || tp.deletedAt !== undefined || tp.archived || tp.archivedFromRoot || Number(tp.conversationId) !== Number(conversationId)) {
      return { ids: [], tokens: [], items: [], block: "" };
    }
    if (effectiveTarget !== "kulo") {
      if (mappedTid === "root" || isActiveRootConversation(conversationId, live.state)) return { ids: [], tokens: [], items: [], block: "" };
      if (live.state.workspaceAgents?.[effectiveTarget]?.enabled === false) return { ids: [], tokens: [], items: [], block: "" };
      if (tp.collaboration && !tp.collaboration.members.includes(effectiveTarget)) return { ids: [], tokens: [], items: [], block: "" };
    }
  }
  const expectedMappedTid = live?.state && Object.keys(live.state.topics ?? {}).length > 0
    ? (live.state.conversationToTopic?.[String(conversationId)] ?? (isActiveRootConversation(conversationId, live.state) ? "root" : undefined))
    : undefined;
  const matching = list.filter((item) => {
    if (Number(item.conversationId) !== Number(conversationId)) return false;
    if (expectedMappedTid !== undefined && item.topicId !== expectedMappedTid) return false;
    if ((item.projectScope ?? null) !== expectedScope || item.targetAgentId !== effectiveTarget) return false;
    const g = doc
      ? ((item.targetKey ? lookupGrantAlias(doc, item.targetKey)?.grant : undefined)
        ?? lookupGrantAlias(doc, item.topicId, "topic")?.grant)
      : undefined;
    if (g) {
      if (g.ownerId !== effectiveTarget && !g.supervisors.includes(effectiveTarget)) return false;
      if (item.generation !== undefined && item.generation > 0 && g.generation !== item.generation) return false;
      if (item.authEpoch && g.authEpoch !== item.authEpoch) return false;
      if (live?.state && (!g.authEpoch.startsWith("wa1:") || g.authEpoch !== computeWorkTargetAuthEpoch(live.state, live.assistantDoc, g))) {
        return false;
      }
    }
    if (live?.continuityDoc && item.targetKey) {
      const goal = resolveGoalInContinuityDoc(live.continuityDoc as WorkContinuityDurableState, item.targetKey);
      if (goal) {
        if (goal.status === "cancelled") return false;
        if (goal.owner !== effectiveTarget && !goal.supervisors.includes(effectiveTarget)) return false;
        if (item.generation !== undefined && item.generation > 0 && goal.generation !== item.generation) return false;
        if (item.authEpoch && goal.authEpoch !== item.authEpoch) return false;
        if (live.state && !g) {
          const liveGoalEpoch = computeWorkTargetAuthEpoch(live.state, live.assistantDoc, {
            targetKey: `goal:${goal.id}`, topicId: goal.topicId, projectId: goal.projectId,
            ownerId: goal.owner, supervisors: goal.supervisors, generation: goal.generation,
          });
          if (goal.authEpoch !== liveGoalEpoch) return false;
        }
      }
    }
    return true;
  });
  if (!matching.length) return { ids: [], tokens: [], items: [], block: "" };
  const lines = matching.map((item) => {
    const sender = P.redactSensitiveText(redact(item.fromAgentId)).trim() || "peer";
    const body = P.redactSecrets(P.redactSensitiveText(redact(item.summary))).trim();
    return `- [${formatTimeShort(item.createdAt)} | from=${sender}] ${body}`;
  });
  return {
    ids: matching.map((m) => m.id),
    tokens: matching.map((m) => ({ id: m.id, revision: m.revision, projectScope: m.projectScope ?? null })),
    items: matching,
    block: `<kulo_deferred_updates>\n以下为成员间暂存的异步状态同步（仅在相关时自然参考，严禁就收到本同步反向发送回执或触发回执乒乓，勿复述内部标记）：\n${lines.join("\n")}\n</kulo_deferred_updates>`,
  };
}

export async function consumeDeferredMailboxInTx(
  tx: Tx, conversationId: number, tokens: readonly DeferredMailboxConsumeToken[],
): Promise<number> {
  if (!tokens.length) return 0;
  const tokenMap = new Map<string, DeferredMailboxConsumeToken>();
  for (const tok of tokens) tokenMap.set(tok.id, tok);
  const doc = await tx.doc(WorkHandoffDoc);
  ensureWorkHandoffState(doc);
  const ck = String(conversationId), prev = doc.deferredMailbox[ck];
  if (!prev?.length) return 0;
  const next = prev.filter((item) => {
    const tok = tokenMap.get(item.id);
    return !tok || !(item.revision === tok.revision && (item.projectScope ?? null) === tok.projectScope);
  });
  if (next.length) doc.deferredMailbox[ck] = next;
  else delete doc.deferredMailbox[ck];
  return prev.length - next.length;
}

export function directMemberOfTopic(state: Readonly<KuloDurableState>, topicId: string | undefined): string | undefined {
  const tp = topicId && topicId !== "root" ? state.topics?.[topicId] : undefined;
  return tp?.collaboration?.kind === "direct" && tp.collaboration.members.length === 1 ? tp.collaboration.members[0] : undefined;
}

export async function getWorkAuthorityGrantInTx(tx: Pick<Tx, "doc">, targetKey: string): Promise<WorkAuthorityGrant | undefined> {
  const doc = await tx.doc(WorkHandoffDoc);
  ensureWorkHandoffState(doc);
  const g = lookupGrantAlias(doc, targetKey)?.grant;
  return g ? { ...g, supervisors: [...g.supervisors] } : undefined;
}

export function resolveMemberRecipientTopic(
  stateDoc: Readonly<KuloDurableState>,
  effectiveOwnerId: string,
  requestedTopicId?: string,
  requestedConversationId?: number,
): { recipientTopicId: string; recipientTopic: P.TopicSummary } {
  const member = stateDoc.workspaceAgents?.[effectiveOwnerId];
  if (!member || member.enabled === false) throw scheduleAuthorityDenied("目标成员不存在或已停用，无法派发跨成员交接。");
  if (requestedTopicId === "root") throw scheduleAuthorityDenied("严禁将工作空间成员的唤醒或信箱消息投递到主会话 root。");
  const recipientTopicId = requestedTopicId ?? member.topicId;
  const recipientTopic = recipientTopicId ? stateDoc.topics?.[recipientTopicId] : undefined;
  if (!recipientTopic || recipientTopic.deletedAt !== undefined || recipientTopic.archived || recipientTopic.archivedFromRoot) {
    throw scheduleAuthorityDenied("目标成员会话不可用。");
  }
  if (recipientTopicId === "root" || (recipientTopic.collaboration && !recipientTopic.collaboration.members.includes(effectiveOwnerId))) {
    throw scheduleAuthorityDenied("目标会话与收件成员归属不匹配，禁止跨会话错投。");
  }
  if (requestedConversationId !== undefined && requestedConversationId !== recipientTopic.conversationId) {
    throw scheduleAuthorityDenied("传入的 conversationId 与目标成员真实会话不符，禁止错投。");
  }
  return { recipientTopicId, recipientTopic };
}

export function registerOrReusePendingWakeInDoc(
  doc: WorkHandoffDurableState,
  seed: Omit<PendingOwnerWakeRecord, "status">,
): { alreadyDispatched: boolean; wakeReceipt: WorkOwnerWakeReceipt; record: PendingOwnerWakeRecord } {
  doc.pendingWakes ??= {};
  const existing = doc.pendingWakes[seed.idempotencyKey];
  const wakeReceipt: WorkOwnerWakeReceipt = {
    id: existing?.receiptId ?? seed.receiptId,
    key: seed.key,
    ownerId: seed.ownerId,
    fromAgentId: seed.fromAgentId,
    priority: seed.priority,
    mode: seed.mode,
    at: existing?.createdAt ?? seed.createdAt,
  };
  if (existing) {
    return { alreadyDispatched: existing.status === "dispatched", wakeReceipt, record: existing };
  }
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
  harness: Harness,
  idempotencyKey: string,
  executors: OwnerWakeExecutors,
  ctx: Context = BG,
): Promise<{ outcome: "dispatched" | "already_dispatched" | "cancelled" | "undispatched"; record?: PendingOwnerWakeRecord }> {
  const existingFlight = activeInProcessWakePromises.get(idempotencyKey);
  if (existingFlight) {
    const joined = await existingFlight;
    const snap = await harness.snapshot(WorkHandoffDoc, ctx);
    const rec = snap?.pendingWakes?.[idempotencyKey];
    if (joined === "dispatched" || rec?.status === "dispatched") {
      return { outcome: "already_dispatched", record: rec };
    }
    return { outcome: joined === "cancelled" ? "cancelled" : "undispatched", record: rec };
  }

  const preSnap = await harness.snapshot(WorkHandoffDoc, ctx);
  const preRec = preSnap?.pendingWakes?.[idempotencyKey];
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
    const nowTs = executors.now?.() ?? Date.now();
    const claim = await harness.commit((tx) => claimPendingOwnerWakeDispatchInTx(tx, idempotencyKey, { leaseId, now: nowTs }), ctx);
    if (claim.outcome === "already_dispatched") {
      resolveFlight("dispatched");
      return { outcome: "already_dispatched", record: claim.record };
    }
    if (claim.outcome === "cancelled" || claim.outcome === "missing") {
      resolveFlight("cancelled");
      return { outcome: "cancelled" };
    }
    if (claim.outcome === "in_flight") {
      resolveFlight("undispatched");
      return { outcome: "undispatched", record: claim.record };
    }

    const rec = claim.record;
    try {
      let cbRes: boolean | void = false;
      const execAt = executors.now?.() ?? Date.now();
      if (rec.mode === "kulo_backstage" && executors.onKuloBackstageWake) {
        const payload: KuloBackstageWakeEvent = rec.backstageEvent
          ? {
              ...rec.backstageEvent,
              idempotencyKey: rec.backstageEvent.idempotencyKey ?? rec.idempotencyKey,
              key: rec.backstageEvent.key || rec.key,
              generation: rec.backstageEvent.generation ?? rec.generation,
            }
          : compact({
              idempotencyKey: rec.idempotencyKey, key: rec.key, generation: rec.generation,
              ownerId: "kulo" as const, fromAgentId: rec.fromAgentId, summary: rec.summary,
              priority: rec.priority, targetKey: rec.targetKey, targetKind: rec.targetKind,
              authEpoch: rec.authEpoch, at: rec.createdAt || execAt,
            });
        cbRes = await executors.onKuloBackstageWake(payload);
      } else if (rec.mode === "member_immediate" && rec.wakeInstruction && executors.onMemberImmediateWake) {
        const payload: MemberImmediateWakeInstruction = {
          ...rec.wakeInstruction,
          idempotencyKey: rec.wakeInstruction.idempotencyKey ?? rec.idempotencyKey,
          key: rec.wakeInstruction.key ?? rec.key,
          generation: rec.wakeInstruction.generation ?? rec.generation,
          targetKey: rec.wakeInstruction.targetKey ?? rec.targetKey,
          targetKind: rec.wakeInstruction.targetKind ?? rec.targetKind,
        };
        cbRes = await executors.onMemberImmediateWake(payload);
      }
      if (cbRes === false) {
        await harness.commit((tx) => releaseOwnerWakeDispatchLeaseInTx(tx, idempotencyKey, leaseId), ctx).catch(() => {});
        resolveFlight("undispatched");
        return { outcome: "undispatched", record: rec };
      }
      const confirmAt = executors.now?.() ?? Date.now();
      const confirmed = await harness.commit((tx) => confirmOwnerWakeDispatchedInTx(tx, idempotencyKey, confirmAt, leaseId), ctx);
      if (!confirmed) {
        resolveFlight("undispatched");
        return { outcome: "undispatched", record: rec };
      }
      resolveFlight("dispatched");
      return { outcome: "dispatched", record: { ...rec, status: "dispatched", dispatchedAt: confirmAt } };
    } catch (err) {
      await harness.commit((tx) => releaseOwnerWakeDispatchLeaseInTx(tx, idempotencyKey, leaseId), ctx).catch(() => {});
      resolveFlight("undispatched");
      throw err;
    }
  } finally {
    activeInProcessLeaseIds.delete(leaseId);
    if (activeInProcessWakePromises.get(idempotencyKey) === flightPromise) {
      activeInProcessWakePromises.delete(idempotencyKey);
    }
  }
}

export interface ReconcilePendingOwnerWakesResult {
  dispatched: string[]; cancelled: string[]; remaining: string[];
}

export async function reconcilePendingOwnerWakes(
  harness: Harness,
  executors: OwnerWakeExecutors,
  ctx: Context = BG,
): Promise<ReconcilePendingOwnerWakesResult> {
  const snap = await harness.snapshot(WorkHandoffDoc, ctx);
  const candidates = Object.values(snap?.pendingWakes ?? {})
    .filter((w): w is PendingOwnerWakeRecord => Boolean(w && (w.status === "pending" || w.status === "dispatching")))
    .sort((a, b) => a.createdAt - b.createdAt);
  const dispatched: string[] = [], cancelled: string[] = [], remaining: string[] = [];
  for (const w of candidates) {
    const hasExec = w.mode === "kulo_backstage"
      ? Boolean(executors.onKuloBackstageWake)
      : Boolean(executors.onMemberImmediateWake && w.wakeInstruction);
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
  if (!entry || Number(entry.conversationId) !== input.caller.conversationId
      || !(KuloUserEntry.is(entry) || UserEntry.is(entry)) || isAutomaticScheduleTurnEntry(entry)) {
    throw scheduleAuthorityDenied("工作移交关联的消息条目不存在、跨会话或并非真实用户消息。");
  }
  const entryText = extractUserEntryPlainText(entry).trim();
  if (!entryText) throw scheduleAuthorityDenied("工作移交关联的用户消息内容为空，无法核验明确移交意图。");
  if (input.userText !== undefined && classifyExplicitWorkTransferText(input.userText) !== classifyExplicitWorkTransferText(entryText)) {
    throw scheduleAuthorityDenied("传入的用户移交文本与真实消息条目内容不一致。");
  }

  const norm = normalizeWorkTargetKey(input.targetKey, input.kind), cleanTarget = input.targetAgentId.trim();
  const entryReceiptKey = String(input.grantedByEntryId);
  const priorReceipt = doc.transferReceipts?.[entryReceiptKey]
    ?? Object.values(doc.transferReceipts ?? {}).find((r) => r.entryId === input.grantedByEntryId);
  if (priorReceipt) {
    if (priorReceipt.normalizedTargetKey !== norm.canonicalKey
        || priorReceipt.mode !== input.mode
        || priorReceipt.targetAgentId !== cleanTarget) {
      throw scheduleAuthorityDenied("同一条用户消息凭据已绑定特定目标、接收成员与权限档位，严禁串授他单或冲突复用。");
    }
    return JSON.parse(JSON.stringify(priorReceipt.grant)) as WorkAuthorityGrant;
  }

  let authTopicId = input.topicId, authProjectId = input.projectId, authOwnerId = input.initialOwnerId;
  const existingGoal = input.kind === "goal" ? resolveGoalInContinuityDoc(continuityDoc, input.targetKey) : undefined;
  if (input.kind === "ticket") {
    const ticket = stateDoc.tickets?.[norm.strippedId];
    if (!ticket || ticket.status === "closed") throw scheduleAuthorityDenied("移交目标工单不存在或已关闭。");
    authTopicId = ticket.originTopicId
      ?? (ticket.originConversationId !== undefined ? stateDoc.conversationToTopic?.[String(ticket.originConversationId)] : undefined) ?? "root";
    if (authProjectId === undefined) authProjectId = ticket.projectId;
    const originTp = authTopicId === "root" ? stateDoc.topics?.root : stateDoc.topics?.[authTopicId];
    const directOwner = directMemberOfTopic(stateDoc, authTopicId);
    authOwnerId ??= authTopicId === "root"
      ? "kulo"
      : originTp?.collaboration?.kind === "topic"
        ? (ticket.memberExecution?.authorId ?? originTp.collaboration.adminId ?? "kulo")
        : (directOwner ?? ticket.memberExecution?.memberId ?? "kulo");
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
  const parentTopicGrant = input.kind !== "topic" ? lookupGrantAlias(doc, authTopicId, "topic")?.grant : undefined;
  const parentDirect = authTopicId === "root" ? "kulo" : directMemberOfTopic(stateDoc, authTopicId);
  const parentOwnerTransferred = Boolean(
    parentTopicGrant && (parentTopicGrant.ownerTransferred === true
      || (parentTopicGrant.ownerTransferred === undefined && (parentTopicGrant.generation > 1
        || (parentDirect !== undefined && parentTopicGrant.ownerId !== parentDirect)
        || (authTopicId === "root" && parentTopicGrant.ownerId !== "kulo")))),
  );
  const isGrantLive = (g: Readonly<WorkAuthorityGrant> | undefined): boolean => Boolean(
    g && g.authEpoch.startsWith("wa1:") && g.authEpoch === computeWorkTargetAuthEpoch(stateDoc, asstDoc, g),
  );
  const prevValid = isGrantLive(prev);
  const parentValid = isGrantLive(parentTopicGrant);

  if (input.mode === "supervisor") {
    if (prev && !prevValid) {
      throw new KuloHttpError(
        409,
        "stale_owner_grant",
        "当前工作的控制权或监督授权因主脑切换或会话变更已失效，禁止借新增 supervisor 重签复活旧 owner，请先重新确认负责人。",
      );
    }
    if (!prev && parentTopicGrant && parentOwnerTransferred && !parentValid) {
      throw new KuloHttpError(
        409,
        "stale_owner_grant",
        "父话题已移交负责人的控制权因主脑切换或会话变更已失效，禁止借子任务新增 supervisor 复活或回退控制权，请先重新确认负责人。",
      );
    }
    if (!prev && existingGoal) {
      const liveGoalEpoch = computeWorkTargetAuthEpoch(stateDoc, asstDoc, {
        targetKey: `goal:${existingGoal.id}`, topicId: existingGoal.topicId,
        projectId: existingGoal.projectId, ownerId: existingGoal.owner,
        supervisors: existingGoal.supervisors, generation: existingGoal.generation,
      });
      if (existingGoal.authEpoch !== liveGoalEpoch) {
        throw new KuloHttpError(
          409,
          "stale_owner_grant",
          "当前 Goal 负责人的授权指纹已失效，禁止借新增 supervisor 复活失效负责人，请先重新确认负责人。",
        );
      }
    }
  }

  const inheritedParent = !prev && parentTopicGrant && parentValid ? parentTopicGrant : undefined;
  if (inheritedParent && parentOwnerTransferred) {
    authOwnerId = inheritedParent.ownerId;
  }
  const seedGrant: Partial<WorkAuthorityGrant> | undefined = prev || existingGoal || inheritedParent ? {
    ...(prev ?? {}),
    targetKey: prev?.targetKey ?? input.targetKey,
    kind: prev?.kind ?? input.kind,
    topicId: prev?.topicId ?? authTopicId,
    projectId: prev?.projectId !== undefined ? prev.projectId : authProjectId,
    ownerId: prev?.ownerId ?? (inheritedParent && parentOwnerTransferred ? inheritedParent.ownerId : authOwnerId),
    supervisors: prev?.supervisors
      ?? (existingGoal ? [...existingGoal.supervisors] : (inheritedParent ? [...inheritedParent.supervisors] : undefined)),
    generation: Math.max(prev?.generation ?? 0, existingGoal?.generation ?? 0, inheritedParent?.generation ?? 0) || undefined,
    revision: prev?.revision,
    authEpoch: prev?.authEpoch,
    ownerTransferred: prev?.ownerTransferred ?? (inheritedParent ? parentOwnerTransferred : undefined),
  } : undefined;

  const knownTargets: KnownWorkTransferTarget[] = [
    ...Object.values(stateDoc.tickets ?? {})
      .filter((tk): tk is P.TicketRecord => Boolean(tk && tk.status !== "closed"))
      .map((tk) => {
        const tid = tk.originTopicId
          ?? (tk.originConversationId !== undefined ? stateDoc.conversationToTopic?.[String(tk.originConversationId)] : undefined)
          ?? "root";
        return {
          kind: "ticket" as const, id: tk.id, topicId: tid,
          ownerId: tk.memberExecution?.memberId ?? directMemberOfTopic(stateDoc, tid),
          title: tk.title, secondaryText: tk.goal,
        };
      }),
    ...Object.values(continuityDoc.goals)
      .filter((g) => Boolean(g && g.status !== "cancelled"))
      .map((g) => ({
        kind: "goal" as const, id: g.id, topicId: g.topicId, ownerId: g.owner,
        title: g.assistantDistillation, secondaryText: g.userWords,
      })),
    ...Object.values(stateDoc.topics ?? {})
      .filter((tp): tp is P.TopicSummary => Boolean(tp && tp.id !== "root" && tp.deletedAt === undefined && !tp.archived && !tp.archivedFromRoot))
      .map((tp) => ({
        kind: "topic" as const, id: tp.id, topicId: tp.id,
        ownerId: directMemberOfTopic(stateDoc, tp.id), title: tp.title,
      })),
  ];

  const nextGrantRevision = Math.max(
    doc.grantRevisionSeq ?? 0,
    prev?.revision ?? 0,
    parentTopicGrant?.revision ?? 0,
    existingGoal?.lastGrantRevision ?? 0,
    existingGoal ? (continuityDoc.goalGrantRevisionHighWater?.[existingGoal.id] ?? 0) : 0,
  ) + 1;
  doc.grantRevisionSeq = nextGrantRevision;

  const next = validateExplicitWorkTransfer(stateDoc, input.caller, seedGrant, input.mode, cleanTarget, {
    userText: entryText, targetKey: input.targetKey, kind: input.kind, topicId: authTopicId, projectId: authProjectId,
    ownerId: authOwnerId, grantedByEntryId: input.grantedByEntryId, revision: nextGrantRevision,
    now: input.now, assistantDoc: asstDoc, knownTargetIds: Object.keys(continuityDoc.goals), knownTargets,
  });
  if (prevMatch && prevMatch.key !== next.targetKey) delete doc.grants[prevMatch.key];
  doc.grants[next.targetKey] = next;
  doc.transferReceipts ??= {};
  doc.transferReceipts[entryReceiptKey] = {
    entryId: input.grantedByEntryId!, normalizedTargetKey: norm.canonicalKey, mode: input.mode,
    targetAgentId: cleanTarget, grant: { ...next, supervisors: [...next.supervisors] }, at: next.updatedAt,
  };
  pruneTransferReceiptsInDoc(doc);
  purgeRevokedDeferredMailboxInDoc(doc, next);
  if (next.kind === "goal" || existingGoal) {
    const syncedGoal = applyGoalAuthorityGrantInDoc(continuityDoc, next, next.updatedAt);
    if (!syncedGoal) {
      throw new KuloHttpError(409, "goal_authority_sync_failed", "Goal 授权同步失败（代次或修订号冲突），已回滚整个移交事务。");
    }
  }
  return next;
}

export const transferWorkAuthority = (harness: Harness, input: TransferWorkAuthorityInput, ctx: Context = BG): Promise<WorkAuthorityGrant> =>
  harness.commit((tx) => transferWorkAuthorityInTx(tx, input), ctx);

export const consumeDeferredMailbox = (
  harness: Harness, conversationId: number, tokens: readonly DeferredMailboxConsumeToken[], ctx: Context = BG,
): Promise<number> => (tokens.length ? harness.commit((tx) => consumeDeferredMailboxInTx(tx, conversationId, tokens), ctx) : Promise.resolve(0));
