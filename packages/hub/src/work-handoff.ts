import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import {
  AssistantEntry, defineDoc, defineExtension, GenerationTask, hook,
  type EntryId, type Harness, type JsonObject, type TaskId, type Tx,
} from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { isNonToolCallAssistantEntry } from "./assistant-proactive-guard.js";
import { AssistantDoc } from "./assistant-state.js";
import { projectScope } from "./chat-project-scope.js";
import { compact, isRecord } from "./core/validation.js";
import {
  admitProactiveDeliveryInTx, allocateProactiveGenerationInTx, classifyProactiveTrack,
  enqueuePrivateAttachNextInTx, ensureProactiveDeliveryState, findSafeTurnUserInsertionIndex,
  ProactiveDeliveryDoc, proactiveDeliveryKey,
  type BackstageReviewOutcome, type HandoffDisposition, type PrivateAttachNextItem,
  type ProactiveDeliveryRecord, type ProactiveDeliveryStatus, type ProactiveDeliveryTrack,
} from "./proactive-delivery.js";
import { KuloProjectsDoc } from "./projects.js";
import {
  evaluateCrossAgentWorkAuthority, isAutomaticScheduleTurnEntry, scheduleAuthorityDenied, validateExplicitWorkTransfer,
  type CrossAgentWorkCaller, type CrossAgentWorkTarget, type WorkAuthorityGrant, type WorkTransferMode,
} from "./schedule-authority.js";
import { isActiveSettingsConversation, SettingsAssistantDoc } from "./settings-doc.js";
import { isOrchestratorConversation, KuloStateDoc } from "./state.js";
import { KuloUserEntry } from "./ui-cards.js";

export interface WorkMaintenanceLogEntry {
  id: string; key: string; summary: string; disposition: "record"; at: number;
}

export interface DeferredMailboxItem {
  id: string; revision: number; targetAgentId: string; conversationId: number;
  topicId: string; projectScope: string | null; fromAgentId: string; summary: string; createdAt: number;
}

export interface DeferredMailboxConsumeToken {
  id: string; revision: number; projectScope: string | null;
}

export interface WorkOwnerWakeReceipt {
  id: string; key: string; ownerId: string; fromAgentId: string;
  priority: boolean; mode: "kulo_backstage" | "member_immediate" | "member_deferred"; at: number;
}

export interface WorkHandoffDurableState {
  grants: Record<string, WorkAuthorityGrant>;
  maintenanceLog: ReadonlyArray<WorkMaintenanceLogEntry>;
  deferredMailbox: Record<string, DeferredMailboxItem[]>;
  mailboxSeq?: number;
  wakeReceipts?: WorkOwnerWakeReceipt[];
}

const MAX_MAINTENANCE_LOG = 128, MAX_DEFERRED_MAILBOX_PER_CONV = 8, MAX_WAKE_RECEIPTS = 64;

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
}

export function isMaintenanceRecordDigested(doc: Readonly<WorkHandoffDurableState> | undefined, key: string): boolean {
  return Boolean(key && Array.isArray(doc?.maintenanceLog) && doc.maintenanceLog.some((e) => e.key === key));
}

export async function getWorkAuthorityGrantInTx(tx: Pick<Tx, "doc">, targetKey: string): Promise<WorkAuthorityGrant | undefined> {
  const doc = await tx.doc(WorkHandoffDoc);
  ensureWorkHandoffState(doc);
  const g = doc.grants[targetKey];
  return g ? { ...g, supervisors: [...g.supervisors] } : undefined;
}

export interface TransferWorkAuthorityInput {
  caller: CrossAgentWorkCaller; targetKey: string; kind: "ticket" | "goal" | "topic"; topicId: string;
  projectId?: string | null; initialOwnerId?: string; mode: WorkTransferMode; targetAgentId: string;
  userText?: string; grantedByEntryId?: number; now?: number;
}

export async function transferWorkAuthorityInTx(tx: Tx, input: TransferWorkAuthorityInput): Promise<WorkAuthorityGrant> {
  const [doc, stateDoc, asstDoc] = await Promise.all([tx.doc(WorkHandoffDoc), tx.doc(KuloStateDoc), tx.doc(AssistantDoc)]);
  ensureWorkHandoffState(doc);
  if (input.grantedByEntryId !== undefined) {
    const entry = await tx.entry(input.grantedByEntryId as EntryId);
    if (entry && isAutomaticScheduleTurnEntry(entry)) {
      throw scheduleAuthorityDenied("自动唤醒或内部中继回合严禁移交工作控制权。");
    }
  }
  const next = validateExplicitWorkTransfer(stateDoc, input.caller, doc.grants[input.targetKey], input.mode, input.targetAgentId, {
    userText: input.userText ?? input.caller.userText, targetKey: input.targetKey, kind: input.kind, topicId: input.topicId,
    projectId: input.projectId, ownerId: input.initialOwnerId, grantedByEntryId: input.grantedByEntryId, now: input.now, assistantDoc: asstDoc,
  });
  doc.grants[input.targetKey] = next;
  return next;
}

export const transferWorkAuthority = (harness: Harness, input: TransferWorkAuthorityInput, ctx: Context = BG): Promise<WorkAuthorityGrant> =>
  harness.commit((tx) => transferWorkAuthorityInTx(tx, input), ctx);

export interface MemberImmediateWakeInstruction {
  targetAgentId: string; conversationId: number; topicId: string; projectScope: string | null;
  fromAgentId: string; summary: string; priority: true; authEpoch: string;
}

export interface KuloBackstageWakeEvent {
  key: string; ownerId: "kulo"; fromAgentId: string; summary: string; priority: boolean; at: number;
}

export interface ExecuteWorkHandoffInput {
  disposition: HandoffDisposition; key: string; id?: string; summary: string; why?: string; now?: number;
  redact?: (t: string) => string; conversationId?: number; topicId?: string; projectScope?: string | null;
  deliveryKey?: string; wakeId?: string; target?: string; generation?: number;
  track?: ProactiveDeliveryTrack; requested?: boolean; isCritical?: boolean; preExistingOwed?: boolean; supersedesDigested?: boolean;
  situationId?: string; situationKey?: string; sourceApp?: string; sourceLabel?: string; title?: string;
  ruleIds?: string[]; requestId?: string; reviewOutcome?: BackstageReviewOutcome; deliveryStatus?: ProactiveDeliveryStatus;
  ownerId?: string; targetKey?: string; targetKind?: "ticket" | "goal" | "topic"; delegatedById?: string;
  expectedAuthEpoch?: string; caller?: CrossAgentWorkCaller; explicitTransferMode?: WorkTransferMode;
  priority?: boolean; isMailboxAck?: boolean; sourceKind?: "normal" | "deferred_mailbox_consumption";
  onKuloBackstageWake?: (event: KuloBackstageWakeEvent) => void | Promise<void>;
  onMemberImmediateWake?: (instruction: MemberImmediateWakeInstruction) => void | Promise<void>;
  deferCallbacks?: boolean;
}

export interface ExecuteWorkHandoffResult {
  disposition: HandoffDisposition; digestedEntry?: WorkMaintenanceLogEntry; suppressedAsDigested?: boolean;
  attachedItem?: PrivateAttachNextItem;
  wakeMode?: "kulo_backstage" | "member_immediate" | "member_deferred" | "suppressed_ping_pong";
  woke?: boolean; wakeReceipt?: WorkOwnerWakeReceipt; wakeInstruction?: MemberImmediateWakeInstruction;
  mailboxItem?: DeferredMailboxItem; deliveryRecord?: ProactiveDeliveryRecord; preservedOwedKeys?: string[];
}

function sanitizeText(raw: string, maxChars: number, redact?: (t: string) => string): string {
  const fn = redact ?? ((t: string) => t);
  return P.redactSecrets(P.redactSensitiveText(fn(raw))).replace(/\s+/g, " ").trim().slice(0, maxChars);
}

async function preserveExistingOwedInTx(
  tx: Tx, keys: readonly (string | undefined)[], situationKey: string | undefined, now: number,
): Promise<string[]> {
  const deliveryDoc = await tx.doc(ProactiveDeliveryDoc);
  ensureProactiveDeliveryState(deliveryDoc);
  const preserved: string[] = [];
  const keySet = new Set(keys.filter((k): k is string => Boolean(k)));
  for (const rec of Object.values(deliveryDoc.records)) {
    if (!keySet.has(rec.key) && (!situationKey || rec.situationKey !== situationKey)) continue;
    if (rec.deliveryStatus === "owed" || rec.preExistingOwed) {
      rec.deliveryStatus = "owed";
      rec.matterObligationPreserved = true;
      rec.updatedAt = Math.max(rec.updatedAt, now);
      preserved.push(rec.key);
    }
  }
  return preserved;
}

export async function executeWorkHandoffInTx(tx: Tx, input: ExecuteWorkHandoffInput): Promise<ExecuteWorkHandoffResult> {
  const now = input.now ?? Date.now();
  const handoffDoc = await tx.doc(WorkHandoffDoc);
  ensureWorkHandoffState(handoffDoc);
  const safeSummary = sanitizeText(input.summary, 800, input.redact);
  const impliedDeliveryKey = input.deliveryKey
    ?? (input.wakeId && (input.target ?? input.topicId)
      ? proactiveDeliveryKey(input.wakeId, input.target ?? input.topicId!, input.generation ?? 1)
      : undefined);

  if (input.disposition === "record") {
    const entry: WorkMaintenanceLogEntry = {
      id: input.id?.trim() || `maint-${now}-${Math.random().toString(36).slice(2, 8)}`,
      key: input.key, summary: safeSummary, disposition: "record", at: now,
    };
    handoffDoc.maintenanceLog = [...handoffDoc.maintenanceLog.filter((e) => e.id !== entry.id), entry].slice(-MAX_MAINTENANCE_LOG);
    const preservedOwedKeys = await preserveExistingOwedInTx(tx, [impliedDeliveryKey, input.key], input.situationKey ?? input.key, now);
    return compact({ disposition: "record" as const, digestedEntry: entry, preservedOwedKeys: preservedOwedKeys.length ? preservedOwedKeys : undefined });
  }

  if (input.disposition === "attach_next") {
    const [stateDoc, projectsDoc] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(KuloProjectsDoc)]);
    const topicId = input.topicId ?? (input.conversationId !== undefined ? stateDoc.conversationToTopic?.[String(input.conversationId)] : undefined) ?? "root";
    const topic = stateDoc.topics?.[topicId];
    const conversationId = input.conversationId ?? topic?.conversationId ?? 1;
    const resolvedScope = input.projectScope !== undefined ? input.projectScope : (topic?.projectId ? projectScope(topic, projectsDoc) : null);
    const attachedItem = await enqueuePrivateAttachNextInTx(tx, {
      id: input.id, conversationId, topicId, summary: safeSummary,
      why: input.why ? sanitizeText(input.why, 300, input.redact) : undefined, projectScope: resolvedScope, createdAt: now,
    });
    const preservedOwedKeys = await preserveExistingOwedInTx(tx, [impliedDeliveryKey], input.situationKey, now);
    return compact({ disposition: "attach_next" as const, attachedItem, preservedOwedKeys: preservedOwedKeys.length ? preservedOwedKeys : undefined });
  }

  if (input.disposition === "wake_owner") {
    if (input.isMailboxAck || input.sourceKind === "deferred_mailbox_consumption" || input.key.startsWith("mailbox-ack:")) {
      return { disposition: "wake_owner", wakeMode: "suppressed_ping_pong", woke: false };
    }
    const [stateDoc, asstDoc, projectsDoc] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(KuloProjectsDoc)]);
    let grant = input.targetKey ? handoffDoc.grants[input.targetKey] : undefined;
    if (input.expectedAuthEpoch && (!grant || grant.authEpoch !== input.expectedAuthEpoch)) {
      throw scheduleAuthorityDenied("工作负责人授权代次已过期，拒绝旧代次唤醒。");
    }
    if (input.explicitTransferMode && input.caller && input.ownerId) {
      const targetKey = input.targetKey ?? input.topicId ?? input.key;
      const targetTopicId = input.topicId ?? stateDoc.workspaceAgents?.[input.ownerId]?.topicId ?? input.caller.topicId;
      grant = validateExplicitWorkTransfer(stateDoc, input.caller, grant, input.explicitTransferMode, input.ownerId, {
        targetKey, kind: input.targetKind ?? "ticket", topicId: targetTopicId, now, assistantDoc: asstDoc,
      });
      handoffDoc.grants[targetKey] = grant;
    }
    const effectiveOwnerId = grant?.ownerId ?? input.ownerId ?? "kulo";
    const fromAgentId = input.caller?.callerId ?? "kulo";
    const preservedOwedKeys = await preserveExistingOwedInTx(tx, [impliedDeliveryKey, input.key], input.situationKey, now);

    // Scenario 1: Target owner is Kulo -> run backstage hook ONLY; never write foreground root chat, never clear owed!
    if (effectiveOwnerId === "kulo") {
      const wakeReceipt: WorkOwnerWakeReceipt = {
        id: input.id?.trim() || `wake-kulo-${now}-${Math.random().toString(36).slice(2, 8)}`,
        key: input.key, ownerId: "kulo", fromAgentId, priority: Boolean(input.priority), mode: "kulo_backstage", at: now,
      };
      handoffDoc.wakeReceipts = [...(handoffDoc.wakeReceipts ?? []), wakeReceipt].slice(-MAX_WAKE_RECEIPTS);
      if (!input.deferCallbacks && input.onKuloBackstageWake) {
        await input.onKuloBackstageWake({
          key: input.key, ownerId: "kulo", fromAgentId, summary: safeSummary, priority: Boolean(input.priority), at: now,
        });
      }
      return compact({
        disposition: "wake_owner" as const, wakeMode: "kulo_backstage" as const, woke: true, wakeReceipt,
        preservedOwedKeys: preservedOwedKeys.length ? preservedOwedKeys : undefined,
      });
    }

    // Scenario 2: Target owner is another member -> verify supervisor/owner authority via schedule-authority.ts!
    const member = stateDoc.workspaceAgents?.[effectiveOwnerId];
    if (!member || member.enabled === false) throw scheduleAuthorityDenied("目标成员不存在或已停用，无法派发跨成员交接。");
    const targetTopicId = input.topicId ?? grant?.topicId ?? member.topicId;
    const targetTopic = targetTopicId ? stateDoc.topics?.[targetTopicId] : undefined;
    if (!targetTopic || targetTopic.deletedAt !== undefined) throw scheduleAuthorityDenied("目标成员会话不可用。");
    if (!input.caller) throw scheduleAuthorityDenied("跨成员唤醒缺少发起方身份上下文。");

    const targetSpec: CrossAgentWorkTarget = {
      targetKey: input.targetKey ?? grant?.targetKey, kind: input.targetKind ?? grant?.kind ?? "ticket",
      topicId: targetTopicId, projectId: targetTopic.projectId ?? grant?.projectId ?? null,
      ownerId: effectiveOwnerId, delegatedById: input.delegatedById, directMemberId: effectiveOwnerId,
      expectedAuthEpoch: input.expectedAuthEpoch,
    };
    const auth = evaluateCrossAgentWorkAuthority(stateDoc, asstDoc, input.caller, targetSpec, grant);
    if (!auth.follow && !auth.control) {
      throw scheduleAuthorityDenied("未持有目标成员任务的监督（supervisor）或负责（owner）权限，禁止唤醒或投递状态。");
    }

    const conversationId = input.conversationId ?? targetTopic.conversationId;
    const resolvedScope = input.projectScope !== undefined ? input.projectScope : (targetTopic.projectId ? projectScope(targetTopic, projectsDoc) : null);

    if (input.priority === true) {
      const wakeInstruction: MemberImmediateWakeInstruction = {
        targetAgentId: effectiveOwnerId, conversationId, topicId: targetTopicId,
        projectScope: resolvedScope, fromAgentId, summary: safeSummary, priority: true, authEpoch: auth.authEpoch,
      };
      const wakeReceipt: WorkOwnerWakeReceipt = {
        id: input.id?.trim() || `wake-mem-${now}-${Math.random().toString(36).slice(2, 8)}`,
        key: input.key, ownerId: effectiveOwnerId, fromAgentId, priority: true, mode: "member_immediate", at: now,
      };
      handoffDoc.wakeReceipts = [...(handoffDoc.wakeReceipts ?? []), wakeReceipt].slice(-MAX_WAKE_RECEIPTS);
      if (!input.deferCallbacks && input.onMemberImmediateWake) await input.onMemberImmediateWake(wakeInstruction);
      return compact({
        disposition: "wake_owner" as const, wakeMode: "member_immediate" as const, woke: true,
        wakeReceipt, wakeInstruction, preservedOwedKeys: preservedOwedKeys.length ? preservedOwedKeys : undefined,
      });
    }

    const nextRevision = (handoffDoc.mailboxSeq ?? 0) + 1;
    handoffDoc.mailboxSeq = nextRevision;
    const mailboxItem: DeferredMailboxItem = {
      id: input.id?.trim() || `mbx-${conversationId}-${now}-${Math.random().toString(36).slice(2, 8)}`,
      revision: nextRevision, targetAgentId: effectiveOwnerId, conversationId, topicId: targetTopicId,
      projectScope: resolvedScope, fromAgentId, summary: safeSummary, createdAt: now,
    };
    const ck = String(conversationId);
    handoffDoc.deferredMailbox[ck] = [
      ...(handoffDoc.deferredMailbox[ck] ?? []).filter((x) => x.id !== mailboxItem.id), mailboxItem,
    ].slice(-MAX_DEFERRED_MAILBOX_PER_CONV);
    const wakeReceipt: WorkOwnerWakeReceipt = {
      id: `wake-def-${mailboxItem.id}`, key: input.key, ownerId: effectiveOwnerId, fromAgentId, priority: false, mode: "member_deferred", at: now,
    };
    handoffDoc.wakeReceipts = [...(handoffDoc.wakeReceipts ?? []), wakeReceipt].slice(-MAX_WAKE_RECEIPTS);
    return compact({
      disposition: "wake_owner" as const, wakeMode: "member_deferred" as const, woke: false,
      wakeReceipt, mailboxItem, preservedOwedKeys: preservedOwedKeys.length ? preservedOwedKeys : undefined,
    });
  }

  // disposition === "deliver"
  const ruleIds = input.ruleIds ?? [];
  const track = input.track ?? classifyProactiveTrack({ matchedRuleCount: ruleIds.length, isCritical: input.isCritical, requested: input.requested });
  if (track === "unrequested" && !input.preExistingOwed && !input.supersedesDigested && isMaintenanceRecordDigested(handoffDoc, input.key)) {
    return { disposition: "deliver", suppressedAsDigested: true };
  }
  const stateDoc = await tx.doc(KuloStateDoc);
  const targetTopicId = input.target ?? input.topicId ?? "root";
  const conversationId = input.conversationId ?? stateDoc.topics?.[targetTopicId]?.conversationId ?? 1;
  const wakeId = input.wakeId ?? input.key;
  const generation = input.generation ?? await allocateProactiveGenerationInTx(tx, wakeId, targetTopicId);
  const deliveryRecord = await admitProactiveDeliveryInTx(tx, {
    wakeId, target: targetTopicId, conversationId, generation, track,
    situationId: input.situationId ?? input.key, situationKey: input.situationKey ?? input.key,
    sourceApp: input.sourceApp ?? "kulo:handoff", sourceLabel: input.sourceLabel ?? "Kulo",
    title: sanitizeText(input.title ?? input.key, 160, input.redact), summary: safeSummary,
    isCritical: input.isCritical, preExistingOwed: input.preExistingOwed, ruleIds,
    requestId: input.requestId ?? `kulo:handoff:${wakeId}:${generation}`,
    reviewOutcome: input.reviewOutcome ?? "publish_requested", disposition: "deliver",
    deliveryStatus: input.deliveryStatus ?? (track === "requested" || input.preExistingOwed ? "owed" : "none"),
    createdAt: now, updatedAt: now,
  });
  return { disposition: "deliver", deliveryRecord: { ...deliveryRecord, ruleIds: [...deliveryRecord.ruleIds] } };
}

export async function executeWorkHandoff(harness: Harness, input: ExecuteWorkHandoffInput, ctx: Context = BG): Promise<ExecuteWorkHandoffResult> {
  const res = await harness.commit((tx) => executeWorkHandoffInTx(tx, { ...input, deferCallbacks: true }), ctx);
  if (res.disposition === "wake_owner" && res.wakeMode === "kulo_backstage" && input.onKuloBackstageWake) {
    await input.onKuloBackstageWake({
      key: input.key, ownerId: "kulo", fromAgentId: input.caller?.callerId ?? "kulo",
      summary: sanitizeText(input.summary, 800, input.redact), priority: Boolean(input.priority), at: input.now ?? Date.now(),
    });
  } else if (res.disposition === "wake_owner" && res.wakeMode === "member_immediate" && res.wakeInstruction && input.onMemberImmediateWake) {
    await input.onMemberImmediateWake(res.wakeInstruction);
  }
  return res;
}

function formatTimeShort(ts?: number): string {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return "已记录";
  const d = new Date(ts);
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
}

export function selectPendingDeferredMailbox(
  doc: Readonly<WorkHandoffDurableState> | undefined,
  conversationId: number,
  currentProjectScope: string | null | undefined,
  redact: (t: string) => string,
  targetAgentId?: string,
): { ids: string[]; tokens: DeferredMailboxConsumeToken[]; items: DeferredMailboxItem[]; block: string } {
  const list = doc?.deferredMailbox?.[String(conversationId)];
  if (!Array.isArray(list) || !list.length) return { ids: [], tokens: [], items: [], block: "" };
  const expectedScope = currentProjectScope ?? null;
  const matching = list.filter((item) => (item.projectScope ?? null) === expectedScope && (!targetAgentId || item.targetAgentId === targetAgentId));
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

export const consumeDeferredMailbox = (
  harness: Harness, conversationId: number, tokens: readonly DeferredMailboxConsumeToken[], ctx: Context = BG,
): Promise<number> => (tokens.length ? harness.commit((tx) => consumeDeferredMailboxInTx(tx, conversationId, tokens), ctx) : Promise.resolve(0));

export function createWorkHandoffExtension(deps: { getHarness: () => Harness | undefined; redact: (t: string) => string }) {
  const pendingByTask = new Map<TaskId, { cid: number; tokens: DeferredMailboxConsumeToken[] }>();
  return defineExtension({
    name: "kulo-work-handoff-mailbox",
    hooks: [hook(GenerationTask, {
      beforeRequest: async ({ messages }, api, ctx) => {
        const harness = messages.length ? deps.getHarness() : undefined;
        if (!harness) return undefined;
        const cid = Number(api.conversationId);
        const [state, settingsDoc, handoffDoc] = await Promise.all([
          api.snapshot(KuloStateDoc, ctx), api.snapshot(SettingsAssistantDoc, ctx), api.snapshot(WorkHandoffDoc, ctx),
        ]);
        if (!isOrchestratorConversation(api.conversationId, state) || isActiveSettingsConversation(api.conversationId, settingsDoc)) return undefined;
        const tid = state?.conversationToTopic?.[String(cid)] ?? "root", topic = state?.topics?.[tid];
        if (topic && (topic.deletedAt || topic.archived || topic.assistant?.mainBrain)) return undefined;

        const page = await api.entries({ order: "descending" }, 32, undefined, ctx);
        const windowAsc = [...page.items].reverse();
        const lastFinalAsstIdx = windowAsc.findLastIndex((e) => AssistantEntry.is(e) && isNonToolCallAssistantEntry(e));
        const currentTurnEntries = windowAsc.slice(lastFinalAsstIdx + 1);
        const isForegroundUserTurn = currentTurnEntries.some((e) => KuloUserEntry.is(e) || e.kind === "pi.user")
          && !currentTurnEntries.some((e) => isAutomaticScheduleTurnEntry(e));
        if (!isForegroundUserTurn) return undefined;

        const currentScope = topic?.projectId ? projectScope(topic, await api.snapshot(KuloProjectsDoc, ctx)) : null;
        const speakerId = topic?.collaboration?.kind === "direct"
          ? topic.collaboration.members[0]
          : topic?.collaboration ? state?.workspaceReplies?.[String(cid)]?.author.id : undefined;
        const pending = selectPendingDeferredMailbox(handoffDoc, cid, currentScope, deps.redact, speakerId);
        if (!pending.block) return undefined;

        const insertAt = findSafeTurnUserInsertionIndex(messages);
        if (insertAt === null) return undefined;
        pendingByTask.set(api.taskId, { cid, tokens: pending.tokens });
        if (pendingByTask.size > 128) {
          const oldest = pendingByTask.keys().next().value;
          if (oldest !== undefined) pendingByTask.delete(oldest);
        }
        const injected = { role: "user" as const, content: pending.block, timestamp: api.now() };
        return { messages: [...messages.slice(0, insertAt), injected, ...messages.slice(insertAt)] };
      },
      afterRun: async (run, api, ctx) => {
        const pending = pendingByTask.get(api.taskId);
        pendingByTask.delete(api.taskId);
        if (!pending || ctx.abortSignal?.aborted) return undefined;
        const harness = deps.getHarness();
        const committedAnswer = harness ? await api.entry(run.answer, ctx).catch(() => undefined) : undefined;
        if (harness && committedAnswer) {
          await consumeDeferredMailbox(harness, pending.cid, pending.tokens, ctx).catch(() => {});
        }
        return undefined;
      },
    })],
  });
}
