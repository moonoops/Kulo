import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import { defineDoc, type Harness, type JsonObject, type Tx } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { AssistantDoc, type AssistantDurableState } from "./assistant-state.js";
import { compact, isRecord } from "./core/validation.js";
import {
  computeWorkTargetAuthEpoch, scheduleAuthorityDenied, type WorkAuthorityGrant, type WorkTransferMode,
} from "./schedule-authority.js";
import { isActiveRootConversation, KuloStateDoc, type KuloDurableState } from "./state.js";
import { ensureWorkContinuityState, resolveGoalInContinuityDoc, WorkContinuityDoc, type WorkContinuityDurableState } from "./work-continuity-doc.js";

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
}
export interface KuloBackstageWakeEvent {
  idempotencyKey?: string; key: string; generation?: number;
  ownerId: "kulo"; fromAgentId: string; summary: string; priority: boolean; at: number;
}
export interface PendingOwnerWakeRecord {
  idempotencyKey: string; receiptId: string; key: string; generation: number;
  mode: "kulo_backstage" | "member_immediate"; ownerId: string; fromAgentId: string;
  summary: string; priority: boolean; targetKey?: string; targetKind?: "ticket" | "goal" | "topic";
  topicId?: string; projectScope?: string | null; authEpoch?: string;
  wakeInstruction?: MemberImmediateWakeInstruction;
  status: "pending" | "dispatched"; createdAt: number; dispatchedAt?: number;
}
export interface WorkTransferIdempotencyReceipt {
  entryId: number; normalizedTargetKey: string; mode: WorkTransferMode;
  targetAgentId: string; grant: WorkAuthorityGrant; at: number;
}
export interface WorkHandoffDurableState {
  grants: Record<string, WorkAuthorityGrant>;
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
  return doc.grants[ticket.id]
    ?? doc.grants[`ticket:${ticket.id}`]
    ?? (ticket.originTopicId ? (doc.grants[ticket.originTopicId] ?? doc.grants[`topic:${ticket.originTopicId}`]) : undefined);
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
  if (!grantValid) {
    return { effectiveConversationId: ticket.originConversationId, transferredOwner: false, grant, grantValid: false };
  }
  const ownerConv = resolveAgentActiveConversation(state, grant.ownerId);
  if (!ownerConv) {
    return { effectiveConversationId: undefined, transferredOwner: true, grant, grantValid: true };
  }
  return {
    effectiveConversationId: ownerConv.conversationId,
    transferredOwner: ownerConv.conversationId !== ticket.originConversationId,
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

export async function confirmOwnerWakeDispatchedInTx(
  tx: Tx, idempotencyKey: string, now = Date.now(),
): Promise<boolean> {
  const doc = await tx.doc(WorkHandoffDoc);
  ensureWorkHandoffState(doc);
  const rec = doc.pendingWakes?.[idempotencyKey];
  if (!rec) return false;
  if (rec.status !== "dispatched") {
    rec.status = "dispatched";
    rec.dispatchedAt = now;
    prunePendingWakesInDoc(doc);
  }
  return true;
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
  if (live?.state && effectiveTarget !== "kulo") {
    if (isActiveRootConversation(conversationId, live.state)) return { ids: [], tokens: [], items: [], block: "" };
    if (live.state.workspaceAgents?.[effectiveTarget]?.enabled === false) return { ids: [], tokens: [], items: [], block: "" };
  }
  const matching = list.filter((item) => {
    if (Number(item.conversationId) !== Number(conversationId)) return false;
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

export interface ReconcilePendingOwnerWakesResult {
  dispatched: string[]; cancelled: string[]; remaining: string[];
}

export async function reconcilePendingOwnerWakes(
  harness: Harness,
  executors: {
    onKuloBackstageWake?: (event: KuloBackstageWakeEvent) => void | Promise<void>;
    onMemberImmediateWake?: (instruction: MemberImmediateWakeInstruction) => void | Promise<void>;
    now?: () => number;
  },
  ctx: Context = BG,
): Promise<ReconcilePendingOwnerWakesResult> {
  const snap = await harness.snapshot(WorkHandoffDoc, ctx);
  const pending = Object.values(snap?.pendingWakes ?? {})
    .filter((w): w is PendingOwnerWakeRecord => Boolean(w && w.status === "pending"))
    .sort((a, b) => a.createdAt - b.createdAt);
  const dispatched: string[] = [], cancelled: string[] = [], remaining: string[] = [];
  for (const w of pending) {
    const check = await harness.commit(async (tx) => {
      const [doc, st, asst, cont] = await Promise.all([
        tx.doc(WorkHandoffDoc), tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(WorkContinuityDoc),
      ]);
      ensureWorkHandoffState(doc); ensureWorkContinuityState(cont);
      const cur = doc.pendingWakes?.[w.idempotencyKey];
      if (!cur || cur.status === "dispatched") return "done" as const;
      if (cur.ownerId !== "kulo") {
        const ag = st.workspaceAgents?.[cur.ownerId];
        const tp = cur.topicId ? st.topics?.[cur.topicId] : (ag?.topicId ? st.topics?.[ag.topicId] : undefined);
        if (!ag || ag.enabled === false || !tp || tp.deletedAt !== undefined || tp.archived || tp.archivedFromRoot) {
          delete doc.pendingWakes![w.idempotencyKey];
          return "cancelled" as const;
        }
      }
      if (cur.targetKey) {
        const g = lookupGrantAlias(doc, cur.targetKey, cur.targetKind)?.grant;
        const goal = resolveGoalInContinuityDoc(cont, cur.targetKey);
        if (g && ((g.ownerId !== cur.ownerId && !g.supervisors.includes(cur.ownerId))
            || (cur.authEpoch && g.authEpoch !== cur.authEpoch)
            || g.authEpoch !== computeWorkTargetAuthEpoch(st, asst, g))) {
          delete doc.pendingWakes![w.idempotencyKey];
          return "cancelled" as const;
        }
        if (goal && (goal.status === "cancelled"
            || (goal.owner !== cur.ownerId && !goal.supervisors.includes(cur.ownerId))
            || (cur.authEpoch && goal.authEpoch !== cur.authEpoch))) {
          delete doc.pendingWakes![w.idempotencyKey];
          return "cancelled" as const;
        }
      }
      return JSON.parse(JSON.stringify(cur)) as PendingOwnerWakeRecord;
    }, ctx);
    if (check === "done") continue;
    if (check === "cancelled") { cancelled.push(w.idempotencyKey); continue; }
    const ts = executors.now?.() ?? Date.now();
    if (check.mode === "kulo_backstage" && executors.onKuloBackstageWake) {
      await executors.onKuloBackstageWake({
        idempotencyKey: check.idempotencyKey, key: check.key, generation: check.generation,
        ownerId: "kulo", fromAgentId: check.fromAgentId,
        summary: check.summary, priority: check.priority, at: ts,
      });
      await harness.commit((tx) => confirmOwnerWakeDispatchedInTx(tx, check.idempotencyKey, ts), ctx);
      dispatched.push(check.idempotencyKey);
    } else if (check.mode === "member_immediate" && check.wakeInstruction && executors.onMemberImmediateWake) {
      await executors.onMemberImmediateWake({
        ...check.wakeInstruction,
        idempotencyKey: check.wakeInstruction.idempotencyKey ?? check.idempotencyKey,
        key: check.wakeInstruction.key ?? check.key,
        generation: check.wakeInstruction.generation ?? check.generation,
      });
      await harness.commit((tx) => confirmOwnerWakeDispatchedInTx(tx, check.idempotencyKey, ts), ctx);
      dispatched.push(check.idempotencyKey);
    } else {
      remaining.push(check.idempotencyKey);
    }
  }
  return { dispatched, cancelled, remaining };
}

export const consumeDeferredMailbox = (
  harness: Harness, conversationId: number, tokens: readonly DeferredMailboxConsumeToken[], ctx: Context = BG,
): Promise<number> => (tokens.length ? harness.commit((tx) => consumeDeferredMailboxInTx(tx, conversationId, tokens), ctx) : Promise.resolve(0));
