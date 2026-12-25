import path from "node:path";
import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import {
  AssistantEntry, defineExtension, GenerationTask, hook, UserEntry,
  type EntryId, type EntryRecord, type Harness, type TaskId, type Tx,
} from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { isNonToolCallAssistantEntry } from "./assistant-proactive-guard.js";
import { AssistantDoc } from "./assistant-state.js";
import { projectScope } from "./chat-project-scope.js";
import { compact } from "./core/validation.js";
import {
  evaluateProactivePreferencesText, getLatestProactivePreferencesDirectorySnapshot,
  isUneditedIdentityPlaceholder, PROACTIVE_PREFERENCES_FILE, readIdentityContext,
} from "./identity-files.js";
import { forgottenForScope, PersonalityDoc } from "./personality-doc.js";
import { relationshipForModel } from "./personality.js";
import {
  admitProactiveDeliveryInTx, allocateProactiveGenerationInTx, classifyProactiveTrack,
  enqueuePrivateAttachNextInTx, ensureProactiveDeliveryState, findSafeTurnUserInsertionIndex,
  ProactiveDeliveryDoc, proactiveDeliveryKey, selectPendingAttachNext, settleProactiveDeliveryInTx, verifyRealPublicationOrReceiptInTx,
  type BackstageReviewOutcome, type HandoffDisposition, type PrivateAttachConsumeToken, type PrivateAttachNextItem,
  type ProactiveDeliveryRecord, type ProactiveDeliveryStatus, type ProactiveDeliveryTrack,
} from "./proactive-delivery.js";
import { KuloProjectsDoc } from "./projects.js";
import {
  classifyExplicitWorkTransferText, computeWorkTargetAuthEpoch, evaluateCrossAgentWorkAuthority,
  extractUserEntryPlainText, isAutomaticScheduleTurnEntry, isNaturalForegroundUserTurnEntries,
  resolveScheduleCallerFromState, scheduleAuthorityDenied, validateExplicitWorkTransfer,
  type CrossAgentWorkCaller, type CrossAgentWorkTarget, type WorkAuthorityGrant, type WorkTransferMode,
} from "./schedule-authority.js";
import { KuloSettingsDoc, resolveEffectiveIdentityDir } from "./settings.js";
import { isActiveSettingsConversation, SettingsAssistantDoc } from "./settings-doc.js";
import { isOrchestratorConversation, KuloStateDoc } from "./state.js";
import { KuloUserEntry } from "./ui-cards.js";
import {
  applyGoalAuthorityGrantInDoc, ensureWorkContinuityState, findLinkedCommitmentsInDoc, isCommitmentOwed,
  preserveCommitmentsOwedInDoc, resolveGoalInContinuityDoc, WorkContinuityDoc,
} from "./work-continuity-doc.js";
import {
  confirmOwnerWakeDispatchedInTx, consumeDeferredMailbox, directMemberOfTopic, ensureWorkHandoffState,
  isMaintenanceRecordDigested, lookupGrantAlias, MAX_DEFERRED_MAILBOX_PER_CONV, MAX_MAINTENANCE_LOG,
  MAX_WAKE_RECEIPTS, normalizeWorkTargetKey, pruneTransferReceiptsInDoc, purgeRevokedDeferredMailboxInDoc,
  registerOrReusePendingWakeInDoc, resolveMemberRecipientTopic, selectPendingDeferredMailbox, WorkHandoffDoc,
  type DeferredMailboxConsumeToken, type DeferredMailboxItem, type KuloBackstageWakeEvent,
  type MemberImmediateWakeInstruction, type WorkMaintenanceLogEntry, type WorkOwnerWakeReceipt,
} from "./work-handoff-mailbox.js";

export * from "./work-handoff-mailbox.js";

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
  const receiptKey = `${input.grantedByEntryId}:${norm.canonicalKey}`;
  const priorReceipt = doc.transferReceipts?.[receiptKey];
  if (priorReceipt) {
    if (priorReceipt.mode !== input.mode || priorReceipt.targetAgentId !== cleanTarget) {
      throw scheduleAuthorityDenied("同一用户消息条目不能冲突地重复移交不同权限或不同成员。");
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
    authOwnerId ??= authTopicId === "root" ? "kulo" : (ticket.memberExecution?.memberId ?? directMemberOfTopic(stateDoc, authTopicId) ?? "kulo");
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
  const seedGrant: Partial<WorkAuthorityGrant> | undefined = prev || existingGoal ? {
    ...prev, targetKey: input.targetKey, kind: prev?.kind ?? input.kind, topicId: prev?.topicId ?? authTopicId,
    projectId: prev?.projectId !== undefined ? prev.projectId : authProjectId, ownerId: prev?.ownerId ?? authOwnerId,
    supervisors: prev?.supervisors ?? (existingGoal ? [...existingGoal.supervisors] : undefined),
    generation: Math.max(prev?.generation ?? 0, existingGoal?.generation ?? 0) || undefined,
  } : undefined;
  const next = validateExplicitWorkTransfer(stateDoc, input.caller, seedGrant, input.mode, cleanTarget, {
    userText: entryText, targetKey: input.targetKey, kind: input.kind, topicId: authTopicId, projectId: authProjectId,
    ownerId: authOwnerId, grantedByEntryId: input.grantedByEntryId, now: input.now, assistantDoc: asstDoc,
  });
  if (prevMatch && prevMatch.key !== next.targetKey) delete doc.grants[prevMatch.key];
  doc.grants[next.targetKey] = next;
  doc.transferReceipts ??= {};
  doc.transferReceipts[receiptKey] = {
    entryId: input.grantedByEntryId!, normalizedTargetKey: norm.canonicalKey, mode: input.mode,
    targetAgentId: cleanTarget, grant: { ...next, supervisors: [...next.supervisors] }, at: next.updatedAt,
  };
  pruneTransferReceiptsInDoc(doc);
  purgeRevokedDeferredMailboxInDoc(doc, next);
  if (next.kind === "goal" || existingGoal) applyGoalAuthorityGrantInDoc(continuityDoc, next, next.updatedAt);
  return next;
}

export const transferWorkAuthority = (harness: Harness, input: TransferWorkAuthorityInput, ctx: Context = BG): Promise<WorkAuthorityGrant> =>
  harness.commit((tx) => transferWorkAuthorityInTx(tx, input), ctx);

export async function tryApplyExplicitWorkTransferFromTurnInTx(
  tx: Tx, cid: number, entries: readonly EntryRecord[], now = Date.now(),
): Promise<WorkAuthorityGrant | undefined> {
  if (!isNaturalForegroundUserTurnEntries(entries)) return undefined;
  const userEntry = [...entries].reverse().find((e) => (KuloUserEntry.is(e) || UserEntry.is(e)) && !isAutomaticScheduleTurnEntry(e));
  if (!userEntry || Number(userEntry.conversationId) !== cid) return undefined;
  const text = extractUserEntryPlainText(userEntry).trim(), mode = text ? classifyExplicitWorkTransferText(text) : null;
  if (!mode) return undefined;
  const [stateDoc, continuityDoc] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(WorkContinuityDoc)]);
  ensureWorkContinuityState(continuityDoc);
  const caller = resolveScheduleCallerFromState(stateDoc, { conversationId: cid, isAutomaticTurn: false });
  if (caller.isWorker || !caller.topicId) return undefined;

  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const namedMembers = Object.values(stateDoc.workspaceAgents ?? {}).filter((a) =>
    Boolean(a && a.enabled !== false && new RegExp(`(?:@\\s*(?:${esc(a.name)}|${esc(a.id)})|(?:转交给?|移交给?|交由|改由)\\s*(?:${esc(a.name)}|${esc(a.id)}))`, "iu").test(text)));
  if (namedMembers.length > 1) return undefined;
  const targetAgentId = namedMembers.length === 1 ? namedMembers[0]!.id
    : /(?:@\s*kulo|(?:转交给?|移交给?|交由|改由)\s*kulo|kulo\s*(?:来|全权)?(?:接手|接管|负责))/iu.test(text) ? "kulo"
    : /(?:你(?:来)?(?:接手|接管|全权负责|负责)|帮我(?:盯|跟进|监督)|\b(?:you\s+own|take\s+over|keep\s+an\s+eye\s+on|supervise)\b)/iu.test(text)
      ? (caller.topicId === "root" ? "kulo" : directMemberOfTopic(stateDoc, caller.topicId)) : undefined;
  if (!targetAgentId) return undefined;

  const findId = <T extends { id: string }>(items: readonly T[]): T | undefined =>
    [...items].filter((it) => it.id.length >= 2 && text.includes(it.id)).sort((a, b) => b.id.length - a.id.length)[0];
  const openTickets = Object.values(stateDoc.tickets ?? {}).filter((t) => t.status !== "closed");
  const openGoals = Object.values(continuityDoc.goals).filter((g) => g.status !== "cancelled");
  const mTicket = findId(openTickets), mGoal = !mTicket ? findId(openGoals) : undefined;
  const topicOfTicket = (t: P.TicketRecord) => t.originTopicId ?? (t.originConversationId !== undefined ? stateDoc.conversationToTopic?.[String(t.originConversationId)] : undefined) ?? "root";
  let targetSpec: { targetKey: string; kind: "ticket" | "goal"; topicId: string } | undefined;
  if (mTicket) targetSpec = { targetKey: `ticket:${mTicket.id}`, kind: "ticket", topicId: topicOfTicket(mTicket) };
  else if (mGoal) targetSpec = { targetKey: `goal:${mGoal.id}`, kind: "goal", topicId: mGoal.topicId };
  else if (caller.topicId !== "root") {
    const topicTickets = openTickets.filter((t) => t.status !== "stopped" && topicOfTicket(t) === caller.topicId);
    const topicGoals = openGoals.filter((g) => g.status !== "completed" && g.topicId === caller.topicId);
    if (topicTickets.length === 1) targetSpec = { targetKey: `ticket:${topicTickets[0]!.id}`, kind: "ticket", topicId: caller.topicId };
    else if (topicGoals.length === 1) targetSpec = { targetKey: `goal:${topicGoals[0]!.id}`, kind: "goal", topicId: caller.topicId };
  }
  if (!targetSpec) return undefined;
  try {
    return await transferWorkAuthorityInTx(tx, { caller, ...targetSpec, mode, targetAgentId, grantedByEntryId: Number(userEntry.id), now });
  } catch { return undefined; }
}

export async function prepareMainBrainNaturalTurnInTx(
  tx: Tx,
  opts: { cid: number; inputEntryIds: readonly number[]; projectScope: string | null; scoped: boolean; authorId: string; redact: (t: string) => string },
): Promise<{ pendingAttach: { ids: string[]; tokens: PrivateAttachConsumeToken[]; block: string }; pendingMailbox: { tokens: DeferredMailboxConsumeToken[]; block: string } } | undefined> {
  if (!opts.inputEntryIds.length) return undefined;
  const entries: EntryRecord[] = [];
  for (const eid of opts.inputEntryIds) {
    const e = await tx.entry(eid as EntryId);
    if (!e || Number(e.conversationId) !== opts.cid) return undefined;
    entries.push(e);
  }
  if (!isNaturalForegroundUserTurnEntries(entries)) return undefined;
  if (entries.some((e) => Boolean(classifyExplicitWorkTransferText(extractUserEntryPlainText(e))))) {
    await tryApplyExplicitWorkTransferFromTurnInTx(tx, opts.cid, entries);
  }
  const [state, assistantDoc, continuityDoc, handoffDoc, freshDelivery] = await Promise.all([
    tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(WorkContinuityDoc), tx.doc(WorkHandoffDoc), tx.doc(ProactiveDeliveryDoc),
  ]);
  const pendingAttach = !opts.scoped
    ? selectPendingAttachNext(freshDelivery, opts.cid, opts.projectScope, opts.redact)
    : { ids: [] as string[], tokens: [] as PrivateAttachConsumeToken[], block: "" };
  const mbx = selectPendingDeferredMailbox(handoffDoc, opts.cid, opts.projectScope, opts.redact, opts.authorId, { state, assistantDoc, continuityDoc });
  return { pendingAttach, pendingMailbox: { tokens: mbx.tokens, block: mbx.block } };
}

export async function resolveProactivePreferencesTextInTx(
  tx: Tx, opts?: { explicitText?: string; ledgerDbPath?: string; projectId?: string | null },
): Promise<{ text: string; revision: number }> {
  const [continuity, settings, personal] = await Promise.all([tx.doc(WorkContinuityDoc), tx.doc(KuloSettingsDoc), tx.doc(PersonalityDoc)]);
  ensureWorkContinuityState(continuity);
  let raw = opts?.explicitText;
  if (raw === undefined) {
    const defDir = opts?.ledgerDbPath ? path.join(path.dirname(opts.ledgerDbPath), "identity") : "";
    const dir = settings?.identity ? resolveEffectiveIdentityDir(settings, defDir) : defDir;
    const diskDoc = dir ? readIdentityContext(dir).find((d) => d.file === PROACTIVE_PREFERENCES_FILE) : undefined;
    const candidate = diskDoc?.text ?? (dir ? getLatestProactivePreferencesDirectorySnapshot(dir)?.content : undefined) ?? continuity.proactivePreferencesSnapshot ?? "";
    raw = isUneditedIdentityPlaceholder(PROACTIVE_PREFERENCES_FILE, candidate) ? "" : candidate;
  }
  const filtered = raw ? relationshipForModel(raw, forgottenForScope(personal, opts?.projectId)).trim() : "";
  return { text: filtered, revision: continuity.proactivePreferencesRevision ?? 0 };
}

export interface ExecuteWorkHandoffInput {
  disposition: HandoffDisposition; key: string; id?: string; summary: string; why?: string; now?: number;
  redact?: (t: string) => string; conversationId?: number; topicId?: string; projectScope?: string | null;
  deliveryKey?: string; wakeId?: string; target?: string; generation?: number;
  track?: ProactiveDeliveryTrack; requested?: boolean; isCritical?: boolean; preExistingOwed?: boolean; supersedesDigested?: boolean;
  proactivePreferencesText?: string; preferenceKind?: string;
  situationId?: string; situationKey?: string; sourceApp?: string; sourceLabel?: string; title?: string;
  ruleIds?: string[]; requestId?: string; reviewOutcome?: BackstageReviewOutcome; deliveryStatus?: ProactiveDeliveryStatus;
  commitmentId?: string; publicationRef?: string; expectedGeneration?: number;
  ownerId?: string; targetKey?: string; targetKind?: "ticket" | "goal" | "topic"; delegatedById?: string;
  expectedAuthEpoch?: string; caller?: CrossAgentWorkCaller; explicitTransferMode?: WorkTransferMode; grantedByEntryId?: number;
  priority?: boolean; isMailboxAck?: boolean; sourceKind?: "normal" | "deferred_mailbox_consumption";
  onKuloBackstageWake?: (event: KuloBackstageWakeEvent) => void | Promise<void>;
  onMemberImmediateWake?: (instruction: MemberImmediateWakeInstruction) => void | Promise<void>;
  deferCallbacks?: boolean;
}

export interface ExecuteWorkHandoffResult {
  disposition: HandoffDisposition; digestedEntry?: WorkMaintenanceLogEntry; suppressedAsDigested?: boolean;
  suppressedByPreferences?: boolean; suppressionReason?: string;
  attachedItem?: PrivateAttachNextItem;
  wakeMode?: "kulo_backstage" | "member_immediate" | "member_deferred" | "suppressed_ping_pong";
  woke?: boolean; pendingDispatch?: boolean; alreadyDispatched?: boolean; idempotencyKey?: string;
  wakeReceipt?: WorkOwnerWakeReceipt; wakeInstruction?: MemberImmediateWakeInstruction;
  mailboxItem?: DeferredMailboxItem; deliveryRecord?: ProactiveDeliveryRecord;
  preservedOwedKeys?: string[]; preservedCommitmentIds?: string[]; syncedCommitmentIds?: string[];
}

const sanitizeText = (raw: string, maxChars: number, redact?: (t: string) => string): string =>
  P.redactSecrets(P.redactSensitiveText((redact ?? ((t: string) => t))(raw))).replace(/\s+/g, " ").trim().slice(0, maxChars);

async function preserveExistingOwedInTx(
  tx: Tx, keys: readonly (string | undefined)[], situationKey: string | undefined, now: number,
): Promise<string[]> {
  const deliveryDoc = await tx.doc(ProactiveDeliveryDoc);
  ensureProactiveDeliveryState(deliveryDoc);
  const preserved: string[] = [], keySet = new Set(keys.filter((k): k is string => Boolean(k)));
  for (const rec of Object.values(deliveryDoc.records)) {
    if ((!keySet.has(rec.key) && (!situationKey || rec.situationKey !== situationKey))
        || rec.reviewOutcome === "cancelled" || rec.deliveryStatus === "published") continue;
    if (rec.deliveryStatus === "owed" || rec.deliveryStatus === "deferred" || rec.preExistingOwed) {
      if (rec.deliveryStatus !== "deferred") rec.deliveryStatus = "owed";
      rec.matterObligationPreserved = true;
      rec.updatedAt = Math.max(rec.updatedAt, now);
      preserved.push(rec.key);
    }
  }
  return preserved;
}

export async function executeWorkHandoffInTx(tx: Tx, input: ExecuteWorkHandoffInput): Promise<ExecuteWorkHandoffResult> {
  const now = input.now ?? Date.now();
  const [handoffDoc, continuityDoc] = await Promise.all([tx.doc(WorkHandoffDoc), tx.doc(WorkContinuityDoc)]);
  ensureWorkHandoffState(handoffDoc); ensureWorkContinuityState(continuityDoc);
  const safeSummary = sanitizeText(input.summary, 800, input.redact);
  const impliedDeliveryKey = input.deliveryKey
    ?? (input.wakeId && (input.target ?? input.topicId) ? proactiveDeliveryKey(input.wakeId, input.target ?? input.topicId!, input.generation ?? 1) : undefined);
  const linkedCommitments = findLinkedCommitmentsInDoc(continuityDoc, input.commitmentId, [impliedDeliveryKey, input.deliveryKey, input.key]);
  const allDeliveryKeys = [impliedDeliveryKey, input.deliveryKey, input.key, ...linkedCommitments.map((c) => c.deliveryRecordKey)];
  const captureOwedPatch = async (sitKey?: string) => {
    const preservedOwedKeys = await preserveExistingOwedInTx(tx, allDeliveryKeys, sitKey, now);
    const preservedCommitmentIds = preserveCommitmentsOwedInDoc(continuityDoc, linkedCommitments, now);
    return { preservedOwedKeys: preservedOwedKeys.length ? preservedOwedKeys : undefined, preservedCommitmentIds: preservedCommitmentIds.length ? preservedCommitmentIds : undefined };
  };

  if (input.disposition === "record") {
    const entry: WorkMaintenanceLogEntry = { id: input.id?.trim() || `maint-${now}-${Math.random().toString(36).slice(2, 8)}`, key: input.key, summary: safeSummary, disposition: "record", at: now };
    handoffDoc.maintenanceLog = [...handoffDoc.maintenanceLog.filter((e) => e.id !== entry.id), entry].slice(-MAX_MAINTENANCE_LOG);
    return compact({ disposition: "record" as const, digestedEntry: entry, ...(await captureOwedPatch(input.situationKey ?? input.key)) });
  }

  if (input.disposition === "attach_next") {
    const [stateDoc, projectsDoc] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(KuloProjectsDoc)]);
    const topicId = input.topicId ?? (input.conversationId !== undefined ? stateDoc.conversationToTopic?.[String(input.conversationId)] : undefined) ?? "root";
    const topic = stateDoc.topics?.[topicId], conversationId = input.conversationId ?? topic?.conversationId ?? 1;
    const resolvedScope = input.projectScope !== undefined ? input.projectScope : (topic?.projectId ? projectScope(topic, projectsDoc) : null);
    const attachedItem = await enqueuePrivateAttachNextInTx(tx, { id: input.id, conversationId, topicId, summary: safeSummary, why: input.why ? sanitizeText(input.why, 300, input.redact) : undefined, projectScope: resolvedScope, createdAt: now });
    return compact({ disposition: "attach_next" as const, attachedItem, ...(await captureOwedPatch(input.situationKey)) });
  }

  if (input.disposition === "wake_owner") {
    if (input.isMailboxAck || input.sourceKind === "deferred_mailbox_consumption" || input.key.startsWith("mailbox-ack:")) {
      return { disposition: "wake_owner", wakeMode: "suppressed_ping_pong", woke: false };
    }
    if (input.expectedAuthEpoch !== undefined && !input.expectedAuthEpoch.startsWith("wa1:")) {
      throw scheduleAuthorityDenied("未知或非法的授权指纹格式（expectedAuthEpoch）。");
    }
    const [stateDoc, asstDoc, projectsDoc] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(KuloProjectsDoc)]);
    if (input.explicitTransferMode) {
      if (!input.caller || !input.ownerId) throw scheduleAuthorityDenied("显式移交并唤醒必须提供有效的发起方上下文与目标成员。");
      const inferredGoal = (input.targetKind === "goal" || input.targetKey?.startsWith("goal:")) ? resolveGoalInContinuityDoc(continuityDoc, input.targetKey) : undefined;
      const tKey = input.targetKey ?? input.topicId ?? input.key;
      const tKind = input.targetKind ?? (inferredGoal || tKey.startsWith("goal:") ? "goal" : tKey.startsWith("topic:") ? "topic" : "ticket");
      const tTopic = inferredGoal?.topicId ?? input.topicId ?? stateDoc.workspaceAgents?.[input.ownerId]?.topicId ?? input.caller.topicId;
      await transferWorkAuthorityInTx(tx, {
        caller: input.caller, targetKey: tKey, kind: tKind, topicId: tTopic,
        mode: input.explicitTransferMode, targetAgentId: input.ownerId, grantedByEntryId: input.grantedByEntryId, now,
      });
    }

    const grant = lookupGrantAlias(handoffDoc, input.targetKey, input.targetKind)?.grant;
    const grantValid = Boolean(grant && grant.authEpoch.startsWith("wa1:") && grant.authEpoch === computeWorkTargetAuthEpoch(stateDoc, asstDoc, grant));
    const isGoalTarget = input.targetKind === "goal" || Boolean(input.targetKey?.startsWith("goal:"));
    const targetGoal = isGoalTarget ? resolveGoalInContinuityDoc(continuityDoc, input.targetKey) : (input.targetKey ? continuityDoc.goals[input.targetKey] : undefined);
    if (isGoalTarget && (!targetGoal || targetGoal.status === "cancelled")) throw scheduleAuthorityDenied("目标 Goal 不存在或已取消，拒绝唤醒。");
    if (targetGoal) {
      const liveGoalEpoch = computeWorkTargetAuthEpoch(stateDoc, asstDoc, {
        targetKey: grant?.targetKey ?? `goal:${targetGoal.id}`, topicId: grant?.topicId ?? targetGoal.topicId,
        projectId: grant?.projectId ?? targetGoal.projectId, ownerId: grant?.ownerId ?? targetGoal.owner,
        generation: grant?.generation ?? targetGoal.generation,
      });
      if ((grant && (!grantValid || grant.generation !== targetGoal.generation || grant.ownerId !== targetGoal.owner))
          || (!grant && targetGoal.authEpoch !== liveGoalEpoch)) {
        throw scheduleAuthorityDenied("Goal 控制权状态或授权指纹已过期，拒绝推进唤醒。");
      }
    }
    if (input.expectedAuthEpoch && ((grant && (!grantValid || grant.authEpoch !== input.expectedAuthEpoch))
        || (!grant && (!targetGoal || targetGoal.authEpoch !== input.expectedAuthEpoch)))) {
      throw scheduleAuthorityDenied("工作负责人授权代次已过期，拒绝旧代次唤醒。");
    }
    if (input.expectedGeneration !== undefined && ((grant && grant.generation !== input.expectedGeneration)
        || (targetGoal && targetGoal.generation !== input.expectedGeneration))) {
      throw scheduleAuthorityDenied("工作控制权代次已过期，拒绝旧代次唤醒。");
    }

    const strippedTicketId = input.targetKey?.replace(/^ticket:/, "");
    const targetTicket = (!isGoalTarget && input.targetKind !== "topic" && strippedTicketId) ? stateDoc.tickets?.[strippedTicketId] : undefined;
    const effectiveOwnerId = input.ownerId ?? (grantValid ? grant?.ownerId : undefined) ?? targetGoal?.owner ?? "kulo";
    const fromAgentId = input.caller?.callerId ?? "kulo";
    const wakeGen = input.generation ?? (grantValid ? grant?.generation : undefined) ?? targetGoal?.generation ?? 1;
    const idempotencyKey = `${input.key}:${wakeGen}`;
    const owedPatch = await captureOwedPatch(input.situationKey);

    if (effectiveOwnerId === "kulo") {
      if (input.caller && (input.caller.isWorker || stateDoc.workspaceAgents?.[input.caller.callerId]?.enabled === false)) {
        throw scheduleAuthorityDenied("非法或已停用的发起方无权触发主脑唤醒。");
      }
      if (input.targetKey || (input.topicId && input.topicId !== "root")) {
        const inferredKind = input.targetKind ?? grant?.kind
          ?? (targetGoal || isGoalTarget ? "goal" : input.targetKey?.startsWith("topic:") || (!input.targetKey && input.topicId) ? "topic" : "ticket");
        if (inferredKind === "ticket" && !targetTicket && !grant) throw scheduleAuthorityDenied("跨成员唤醒关联的目标工单不存在。");
        const workTopicId = grant?.topicId ?? targetGoal?.topicId ?? targetTicket?.originTopicId
          ?? (targetTicket?.originConversationId !== undefined ? stateDoc.conversationToTopic?.[String(targetTicket.originConversationId)] : undefined)
          ?? input.topicId ?? "root";
        const baseOwner = targetGoal?.owner ?? targetTicket?.memberExecution?.memberId ?? directMemberOfTopic(stateDoc, workTopicId) ?? "kulo";
        const delegator = input.delegatedById
          ?? (targetTicket ? (targetTicket.originTopicId === "root" || targetTicket.memberExecution?.authorId === "kulo" ? "kulo" : targetTicket.memberExecution?.authorId) : undefined);
        const kuloCaller = resolveScheduleCallerFromState(stateDoc, { conversationId: stateDoc.topics?.root?.conversationId ?? 1, topicId: "root", isAutomaticTurn: false });
        const kuloAuth = evaluateCrossAgentWorkAuthority(stateDoc, asstDoc, kuloCaller, {
          targetKey: grant?.targetKey ?? input.targetKey, kind: inferredKind, topicId: workTopicId,
          projectId: grant?.projectId ?? targetGoal?.projectId ?? targetTicket?.projectId ?? stateDoc.topics?.[workTopicId]?.projectId ?? null,
          ownerId: baseOwner, delegatedById: delegator, directMemberId: directMemberOfTopic(stateDoc, workTopicId),
          expectedAuthEpoch: input.expectedAuthEpoch,
        }, grant);
        if (grant) {
          if (!kuloAuth.grantValid || (kuloAuth.role !== "owner" && kuloAuth.role !== "supervisor") || (!kuloAuth.control && !kuloAuth.follow)) {
            throw scheduleAuthorityDenied("Kulo 对该跨成员目标的负责或监督授权不存在或已失效，拒绝唤醒。");
          }
        } else if (targetGoal) {
          if (targetGoal.owner !== "kulo" && !targetGoal.supervisors.includes("kulo")) throw scheduleAuthorityDenied("Kulo 未持有该 Goal 的负责或监督权限，拒绝唤醒。");
        } else if ((kuloAuth.role !== "owner" && kuloAuth.role !== "delegator") || (!kuloAuth.control && !kuloAuth.follow)) {
          throw scheduleAuthorityDenied("Kulo 未持有该跨成员目标的控制权、监督权或原始委派权，拒绝唤醒。");
        }
      }
      const reg = registerOrReusePendingWakeInDoc(handoffDoc, {
        idempotencyKey, receiptId: input.id?.trim() || `wake-kulo-${now}-${Math.random().toString(36).slice(2, 8)}`,
        key: input.key, generation: wakeGen, mode: "kulo_backstage", ownerId: "kulo", fromAgentId, summary: safeSummary,
        priority: Boolean(input.priority), targetKey: grant?.targetKey ?? input.targetKey,
        targetKind: input.targetKind ?? grant?.kind, authEpoch: grant?.authEpoch ?? targetGoal?.authEpoch, createdAt: now,
      });
      if (reg.alreadyDispatched) {
        return compact({ disposition: "wake_owner" as const, wakeMode: "kulo_backstage" as const, woke: true, alreadyDispatched: true, idempotencyKey, ...owedPatch });
      }
      if (!input.deferCallbacks && input.onKuloBackstageWake) {
        await input.onKuloBackstageWake({
          idempotencyKey, key: input.key, generation: wakeGen, ownerId: "kulo", fromAgentId,
          summary: safeSummary, priority: Boolean(input.priority), at: now,
        });
        await confirmOwnerWakeDispatchedInTx(tx, idempotencyKey, now);
        return compact({ disposition: "wake_owner" as const, wakeMode: "kulo_backstage" as const, woke: true, idempotencyKey, wakeReceipt: reg.wakeReceipt, ...owedPatch });
      }
      return compact({ disposition: "wake_owner" as const, wakeMode: "kulo_backstage" as const, woke: false, pendingDispatch: true, idempotencyKey, wakeReceipt: reg.wakeReceipt, ...owedPatch });
    }

    const { recipientTopicId, recipientTopic } = resolveMemberRecipientTopic(stateDoc, effectiveOwnerId, input.topicId, input.conversationId);
    if (!input.caller) throw scheduleAuthorityDenied("跨成员唤醒缺少发起方身份上下文。");

    const authTopicId = grant?.topicId ?? targetGoal?.topicId ?? targetTicket?.originTopicId ?? recipientTopicId;
    const targetSpec: CrossAgentWorkTarget = {
      targetKey: grant?.targetKey ?? input.targetKey, kind: input.targetKind ?? grant?.kind ?? (targetGoal ? "goal" : "ticket"),
      topicId: authTopicId, projectId: recipientTopic.projectId ?? grant?.projectId ?? targetGoal?.projectId ?? null,
      ownerId: grantValid && grant ? grant.ownerId : (targetGoal?.owner ?? effectiveOwnerId),
      delegatedById: input.delegatedById, directMemberId: directMemberOfTopic(stateDoc, authTopicId) ?? effectiveOwnerId,
      expectedAuthEpoch: input.expectedAuthEpoch,
    };
    const auth = evaluateCrossAgentWorkAuthority(stateDoc, asstDoc, input.caller, targetSpec, grant);
    if (grant && !auth.grantValid) throw scheduleAuthorityDenied("跨成员工作授权已失效（authEpoch 不匹配），禁止唤醒或投递。");
    if (!auth.follow && !auth.control) throw scheduleAuthorityDenied("未持有目标成员任务的监督（supervisor）或负责（owner）权限，禁止唤醒或投递状态。");
    if (grantValid && grant && grant.ownerId !== effectiveOwnerId && !grant.supervisors.includes(effectiveOwnerId)) {
      throw scheduleAuthorityDenied("目标成员已不再持有该工作的负责或监督权限，禁止向已撤权成员投递更新。");
    }

    const conversationId = recipientTopic.conversationId;
    const resolvedScope = input.projectScope !== undefined ? input.projectScope : (recipientTopic.projectId ? projectScope(recipientTopic, projectsDoc) : null);
    const boundEpoch = (grantValid ? grant?.authEpoch : undefined) ?? targetGoal?.authEpoch ?? auth.authEpoch;
    const boundGen = (grantValid ? grant?.generation : undefined) ?? targetGoal?.generation ?? 0;
    const boundTargetKey = grant?.targetKey ?? (targetGoal ? `goal:${targetGoal.id}` : input.targetKey ?? `topic:${recipientTopicId}`);

    if (input.priority === true) {
      const seedInstruction: MemberImmediateWakeInstruction = {
        idempotencyKey, key: input.key, generation: wakeGen,
        targetAgentId: effectiveOwnerId, conversationId, topicId: recipientTopicId,
        projectScope: resolvedScope, fromAgentId, summary: safeSummary, priority: true, authEpoch: boundEpoch,
      };
      const reg = registerOrReusePendingWakeInDoc(handoffDoc, {
        idempotencyKey, receiptId: input.id?.trim() || `wake-mem-${now}-${Math.random().toString(36).slice(2, 8)}`,
        key: input.key, generation: wakeGen, mode: "member_immediate", ownerId: effectiveOwnerId, fromAgentId,
        summary: safeSummary, priority: true, targetKey: boundTargetKey, targetKind: targetSpec.kind,
        topicId: recipientTopicId, projectScope: resolvedScope, authEpoch: boundEpoch, wakeInstruction: seedInstruction, createdAt: now,
      });
      const rawInst = reg.record.wakeInstruction ?? seedInstruction;
      const wakeInstruction: MemberImmediateWakeInstruction = {
        ...rawInst,
        idempotencyKey: rawInst.idempotencyKey ?? idempotencyKey,
        key: rawInst.key ?? input.key,
        generation: rawInst.generation ?? wakeGen,
      };
      if (reg.alreadyDispatched) {
        return compact({ disposition: "wake_owner" as const, wakeMode: "member_immediate" as const, woke: true, alreadyDispatched: true, idempotencyKey, wakeInstruction, ...owedPatch });
      }
      if (!input.deferCallbacks && input.onMemberImmediateWake) {
        await input.onMemberImmediateWake(wakeInstruction);
        await confirmOwnerWakeDispatchedInTx(tx, idempotencyKey, now);
        return compact({ disposition: "wake_owner" as const, wakeMode: "member_immediate" as const, woke: true, idempotencyKey, wakeReceipt: reg.wakeReceipt, wakeInstruction, ...owedPatch });
      }
      return compact({ disposition: "wake_owner" as const, wakeMode: "member_immediate" as const, woke: false, pendingDispatch: true, idempotencyKey, wakeReceipt: reg.wakeReceipt, wakeInstruction, ...owedPatch });
    }

    const nextRevision = (handoffDoc.mailboxSeq ?? 0) + 1, ck = String(conversationId);
    handoffDoc.mailboxSeq = nextRevision;
    const mailboxItem: DeferredMailboxItem = compact({
      id: input.id?.trim() || `mbx-${conversationId}-${now}-${Math.random().toString(36).slice(2, 8)}`,
      revision: nextRevision, targetAgentId: effectiveOwnerId, conversationId, topicId: recipientTopicId,
      projectScope: resolvedScope, fromAgentId, summary: safeSummary, targetKey: boundTargetKey, generation: boundGen, authEpoch: boundEpoch, createdAt: now,
    });
    handoffDoc.deferredMailbox[ck] = [...(handoffDoc.deferredMailbox[ck] ?? []).filter((x) => x.id !== mailboxItem.id), mailboxItem].slice(-MAX_DEFERRED_MAILBOX_PER_CONV);
    const wakeReceipt: WorkOwnerWakeReceipt = { id: `wake-def-${mailboxItem.id}`, key: input.key, ownerId: effectiveOwnerId, fromAgentId, priority: false, mode: "member_deferred", at: now };
    handoffDoc.wakeReceipts = [...(handoffDoc.wakeReceipts ?? []), wakeReceipt].slice(-MAX_WAKE_RECEIPTS);
    return compact({ disposition: "wake_owner" as const, wakeMode: "member_deferred" as const, woke: false, wakeReceipt, mailboxItem, ...owedPatch });
  }

  // disposition === "deliver"
  const ruleIds = input.ruleIds ?? [], effectivePreExistingOwed = Boolean(input.preExistingOwed || linkedCommitments.some(isCommitmentOwed));
  const track = input.track ?? classifyProactiveTrack({ matchedRuleCount: ruleIds.length, isCritical: input.isCritical, requested: Boolean(input.requested || effectivePreExistingOwed) });
  if (track === "unrequested" && !effectivePreExistingOwed && !input.supersedesDigested && isMaintenanceRecordDigested(handoffDoc, input.key)) {
    return { disposition: "deliver", suppressedAsDigested: true };
  }
  const [stateDoc, deliveryDoc, asstDoc] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(ProactiveDeliveryDoc), tx.doc(AssistantDoc)]);
  ensureProactiveDeliveryState(deliveryDoc);
  const targetTopicId = input.target ?? input.topicId ?? linkedCommitments[0]?.topicId ?? "root";
  const targetTopic = stateDoc.topics?.[targetTopicId];
  const conversationId = input.conversationId ?? targetTopic?.conversationId ?? linkedCommitments[0]?.conversationId ?? 1;
  const pubRef = input.publicationRef?.trim(), logicalWakeId = input.wakeId ?? input.key;
  const latestGen = deliveryDoc.generations?.[`${logicalWakeId}:${targetTopicId}`];
  const latestKey = latestGen ? proactiveDeliveryKey(logicalWakeId, targetTopicId, latestGen) : undefined;
  const latestRec = latestKey ? deliveryDoc.records[latestKey] : undefined;
  const reusableKey = input.generation === undefined
    ? ([input.deliveryKey, latestRec && latestRec.reviewOutcome !== "failed" && latestRec.reviewOutcome !== "uncertain" && latestRec.reviewOutcome !== "cancelled" ? latestKey : undefined,
        ...(!input.wakeId ? linkedCommitments.map((c) => c.deliveryRecordKey) : [])].find((k) => Boolean(k && deliveryDoc.records[k])))
    : (deliveryDoc.records[proactiveDeliveryKey(logicalWakeId, targetTopicId, input.generation)]
        ? proactiveDeliveryKey(logicalWakeId, targetTopicId, input.generation) : undefined);

  const isRealPublished = await verifyRealPublicationOrReceiptInTx(tx, {
    conversationId, publicationRef: pubRef, deliveryRecord: reusableKey ? deliveryDoc.records[reusableKey] : undefined,
  });
  if (!isRealPublished && track === "unrequested" && !effectivePreExistingOwed) {
    const { text: prefsText } = await resolveProactivePreferencesTextInTx(tx, {
      explicitText: input.proactivePreferencesText, projectId: targetTopic?.projectId,
    });
    const prefEval = evaluateProactivePreferencesText(prefsText, {
      track: "unrequested", isCritical: input.isCritical, kind: input.preferenceKind,
      topicId: targetTopicId, topicTitle: targetTopic?.title, sourceApp: input.sourceApp,
      title: input.title ?? input.key, summary: safeSummary, nowMs: now, timezone: asstDoc.quietHours?.timezone,
    });
    if (!prefEval.allowed) {
      return compact({
        disposition: "deliver" as const, suppressedByPreferences: true,
        suppressionReason: prefEval.reason ?? prefEval.action,
      });
    }
  }
  const requestedDeliveryStatus: ProactiveDeliveryStatus = isRealPublished
    ? "published"
    : input.deliveryStatus && input.deliveryStatus !== "published"
      ? input.deliveryStatus
      : (track === "requested" || effectivePreExistingOwed ? "owed" : "none");

  let deliveryRecord = reusableKey ? deliveryDoc.records[reusableKey]! : await admitProactiveDeliveryInTx(tx, {
    wakeId: logicalWakeId, target: targetTopicId, conversationId,
    generation: input.generation ?? await allocateProactiveGenerationInTx(tx, logicalWakeId, targetTopicId),
    track, situationId: input.situationId ?? input.key, situationKey: input.situationKey ?? input.key,
    sourceApp: input.sourceApp ?? "kulo:handoff", sourceLabel: input.sourceLabel ?? "Kulo",
    title: sanitizeText(input.title ?? input.key, 160, input.redact), summary: safeSummary,
    isCritical: input.isCritical, preExistingOwed: effectivePreExistingOwed, ruleIds,
    publicationRef: isRealPublished ? pubRef : undefined,
    requestId: input.requestId ?? `kulo:handoff:${logicalWakeId}`,
    reviewOutcome: input.reviewOutcome ?? (!isRealPublished && requestedDeliveryStatus === "owed" ? "pending" : "publish_requested"),
    disposition: "deliver", deliveryStatus: requestedDeliveryStatus, createdAt: now, updatedAt: now,
  });
  if (isRealPublished && deliveryRecord.deliveryStatus !== "published") {
    deliveryRecord = (await settleProactiveDeliveryInTx(tx, deliveryRecord.key, {
      reviewOutcome: "publish_requested", disposition: "deliver", deliveryStatus: "published", publicationRef: pubRef, now,
    })) ?? deliveryRecord;
  }
  const preservedCommitmentIds: string[] = [], syncedCommitmentIds: string[] = [];
  for (const c of linkedCommitments) {
    if (c.status === "cancelled") continue;
    c.deliveryRecordKey = deliveryRecord.key;
    if (isRealPublished && deliveryRecord.deliveryStatus === "published") {
      c.status = "fulfilled"; c.updatedAt = now; syncedCommitmentIds.push(c.id);
    } else if (isCommitmentOwed(c)) {
      if (requestedDeliveryStatus === "deferred") c.status = "deferred";
      c.updatedAt = Math.max(c.updatedAt, now); preservedCommitmentIds.push(c.id);
    }
  }
  if (preservedCommitmentIds.length || syncedCommitmentIds.length) continuityDoc.revision++;
  return compact({ disposition: "deliver" as const, deliveryRecord: JSON.parse(JSON.stringify(deliveryRecord)) as ProactiveDeliveryRecord, preservedCommitmentIds: preservedCommitmentIds.length ? preservedCommitmentIds : undefined, syncedCommitmentIds: syncedCommitmentIds.length ? syncedCommitmentIds : undefined });
}

export async function executeWorkHandoff(harness: Harness, input: ExecuteWorkHandoffInput, ctx: Context = BG): Promise<ExecuteWorkHandoffResult> {
  const res = await harness.commit((tx) => executeWorkHandoffInTx(tx, { ...input, deferCallbacks: true }), ctx);
  if (res.disposition !== "wake_owner" || res.alreadyDispatched || !res.pendingDispatch || !res.idempotencyKey) return res;
  const now = input.now ?? Date.now();
  if (res.wakeMode === "kulo_backstage" && input.onKuloBackstageWake) {
    const parsedGen = Number(res.idempotencyKey.split(":").at(-1));
    await input.onKuloBackstageWake({
      idempotencyKey: res.idempotencyKey, key: input.key,
      generation: Number.isSafeInteger(parsedGen) && parsedGen > 0 ? parsedGen : (input.generation ?? 1),
      ownerId: "kulo", fromAgentId: input.caller?.callerId ?? "kulo",
      summary: sanitizeText(input.summary, 800, input.redact), priority: Boolean(input.priority), at: now,
    });
    await harness.commit((tx) => confirmOwnerWakeDispatchedInTx(tx, res.idempotencyKey!, now), ctx);
    const { pendingDispatch: _p, ...settled } = res;
    return { ...settled, woke: true };
  }
  if (res.wakeMode === "member_immediate" && res.wakeInstruction && input.onMemberImmediateWake) {
    await input.onMemberImmediateWake(res.wakeInstruction);
    await harness.commit((tx) => confirmOwnerWakeDispatchedInTx(tx, res.idempotencyKey!, now), ctx);
    const { pendingDispatch: _p, ...settled } = res;
    return { ...settled, woke: true };
  }
  return res;
}

export function createWorkHandoffExtension(deps: { getHarness: () => Harness | undefined; redact: (t: string) => string }) {
  const pendingByTask = new Map<TaskId, { cid: number; tokens: DeferredMailboxConsumeToken[] }>();
  return defineExtension({
    name: "kulo-work-handoff-mailbox",
    hooks: [hook(GenerationTask, {
      beforeRequest: async ({ messages }, api, ctx) => {
        const harness = messages.length ? deps.getHarness() : undefined;
        if (!harness) return undefined;
        const cid = Number(api.conversationId);
        const [state, settingsDoc] = await Promise.all([api.snapshot(KuloStateDoc, ctx), api.snapshot(SettingsAssistantDoc, ctx)]);
        if (!isOrchestratorConversation(api.conversationId, state) || isActiveSettingsConversation(api.conversationId, settingsDoc)) return undefined;
        const tid = state?.conversationToTopic?.[String(cid)] ?? "root", topic = state?.topics?.[tid];
        if (topic && (topic.deletedAt || topic.archived || topic.assistant?.mainBrain)) return undefined;

        const page = await api.entries({ order: "descending" }, 32, undefined, ctx);
        const windowAsc = [...page.items].reverse();
        const lastFinalAsstIdx = windowAsc.findLastIndex((e) => AssistantEntry.is(e) && isNonToolCallAssistantEntry(e));
        const currentTurnEntries = windowAsc.slice(lastFinalAsstIdx + 1);
        if (!isNaturalForegroundUserTurnEntries(currentTurnEntries)) return undefined;

        if (currentTurnEntries.some((e) => Boolean(classifyExplicitWorkTransferText(extractUserEntryPlainText(e))))) {
          await harness.commit((tx) => tryApplyExplicitWorkTransferFromTurnInTx(tx, cid, currentTurnEntries, api.now()), ctx).catch(() => {});
        }
        const [liveState, handoffDoc, asstDoc, continuityDoc, projDoc] = await Promise.all([
          api.snapshot(KuloStateDoc, ctx), api.snapshot(WorkHandoffDoc, ctx),
          api.snapshot(AssistantDoc, ctx), api.snapshot(WorkContinuityDoc, ctx), api.snapshot(KuloProjectsDoc, ctx),
        ]);
        const currentScope = topic?.projectId ? projectScope(topic, projDoc) : null;
        const speakerId = (topic?.collaboration?.kind === "direct"
          ? topic.collaboration.members[0]
          : topic?.collaboration ? liveState?.workspaceReplies?.[String(cid)]?.author.id : "kulo") || "kulo";
        const pending = selectPendingDeferredMailbox(handoffDoc, cid, currentScope, deps.redact, speakerId, {
          state: liveState, assistantDoc: asstDoc, continuityDoc,
        });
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
