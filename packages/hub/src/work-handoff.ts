import path from "node:path";
import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import {
  AssistantEntry, defineExtension, GenerationTask, hook, UserEntry,
  type ConversationId, type EntryId, type EntryRecord, type Harness, type TaskId, type Tx,
} from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { isNonToolCallAssistantEntry } from "./assistant-proactive-guard.js";
import { AssistantDoc } from "./assistant-state.js";
import { projectScope } from "./chat-project-scope.js";
import { KuloUserEntry } from "./chat-submissions.js";
import { KuloHttpError } from "./core/errors.js";
import { compact } from "./core/validation.js";
import {
  evaluateProactivePreferencesText, getLatestProactivePreferencesDirectorySnapshot,
  isUneditedIdentityPlaceholder, PROACTIVE_PREFERENCES_FILE, readIdentityContext,
} from "./identity-files.js";
import { forgottenForScope, PersonalityDoc } from "./personality-doc.js";
import { relationshipForModel } from "./personality.js";
import {
  admitProactiveDeliveryInTx, allocateProactiveGenerationInTx, bindProactiveRequestIdToGeneration,
  classifyProactiveTrack, enqueuePrivateAttachNextInTx, ensureProactiveDeliveryState,
  findSafeTurnUserInsertionIndex, ProactiveDeliveryDoc, proactiveDeliveryKey, resolveDeliveryObligationId,
  selectPendingAttachNext, settleProactiveDeliveryInTx, verifyRealPublicationOrReceiptInTx,
  type BackstageReviewOutcome, type HandoffDisposition, type PrivateAttachConsumeToken, type PrivateAttachNextItem,
  type ProactiveDeliveryRecord, type ProactiveDeliveryStatus, type ProactiveDeliveryTrack,
} from "./proactive-delivery.js";
import { KuloProjectsDoc } from "./projects.js";
import {
  classifyExplicitWorkTransferText, evaluateCrossAgentWorkAuthority,
  extractTargetPhraseHits, extractUserEntryPlainText, hasUnconflictedDeicticTransferRef,
  isAutomaticScheduleTurnEntry, isNaturalForegroundUserTurnEntries,
  resolveScheduleCallerFromState, scheduleAuthorityDenied,
  type CrossAgentWorkCaller, type CrossAgentWorkTarget, type KnownWorkTransferTarget,
  type WorkAuthorityGrant, type WorkTransferMode,
} from "./schedule-authority.js";
import { KuloSettingsDoc, resolveEffectiveIdentityDir } from "./settings.js";
import { isActiveSettingsConversation, SettingsAssistantDoc } from "./settings-doc.js";
import { isOrchestratorConversation, KuloStateDoc } from "./state.js";
import {
  assertNotBackupRestoreFrozen, ensureWorkContinuityState, findLinkedCommitmentsInDoc, isCommitmentOwed,
  preserveCommitmentsOwedInDoc, resolveGoalInContinuityDoc, WorkContinuityDoc,
} from "./work-continuity-doc.js";
import {
  confirmOwnerWakeDispatchedInTx, consumeDeferredMailbox, directMemberOfTopic, dispatchPendingOwnerWakeWithLease,
  ensureWorkHandoffState, findTicketWorkGrant, isGoalWorkAuthorityLiveInDocs, isMaintenanceRecordDigested,
  isOwnerWakeBackupFrozenInDocs, isWorkGrantLiveInDocs, lookupGrantAlias,
  MAX_DEFERRED_MAILBOX_PER_CONV, MAX_MAINTENANCE_LOG, MAX_WAKE_RECEIPTS,
  registerOrReusePendingWakeInDoc, resolveMemberRecipientTopic,
  selectPendingDeferredMailbox, transferWorkAuthorityInTx, WorkHandoffDoc,
  type DeferredMailboxConsumeToken, type DeferredMailboxItem, type KuloBackstageWakeEvent,
  type MemberImmediateWakeInstruction, type OwnerWakeCallbackResult, type WorkMaintenanceLogEntry, type WorkOwnerWakeReceipt,
} from "./work-handoff-mailbox.js";

export * from "./work-handoff-mailbox.js";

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
    Boolean(a && a.id !== "kulo" && a.enabled !== false && new RegExp(`(?:@\\s*(?:${esc(a.name)}|${esc(a.id)})(?![A-Za-z0-9_-])|(?:转交给?|移交给?|交由|改由|交给|让|请)\\s*@?\\s*(?:${esc(a.name)}|${esc(a.id)})(?![A-Za-z0-9_-]))`, "iu").test(text)));
  if (namedMembers.length > 1) return undefined;
  const targetAgentId = namedMembers.length === 1 ? namedMembers[0]!.id
    : /(?:@\s*kulo(?![A-Za-z0-9_-])|(?:转交给?|移交给?|交由|改由|交给|让|请)\s*@?\s*kulo(?![A-Za-z0-9_-])|\bkulo\b\s*(?:来|全权)?(?:接手|接管|负责))/iu.test(text) ? "kulo"
    : /(?:(?:你|由你)(?:来)?(?:接手|接管|全权负责|负责)|帮我(?:盯|跟进|监督)|\b(?:you\s+own|take\s+over|keep\s+an\s+eye\s+on|supervise)\b)/iu.test(text)
      ? (caller.topicId === "root" ? "kulo" : directMemberOfTopic(stateDoc, caller.topicId)) : undefined;
  if (!targetAgentId) return undefined;

  const matchIds = <T extends { id: string }>(items: readonly T[]): T[] => {
    const hits = items.filter((it) => it.id.length >= 2 && new RegExp(`(?<![A-Za-z0-9_-])${esc(it.id)}(?![A-Za-z0-9_-])`, "u").test(text));
    return hits.filter((it) => !hits.some((o) => o !== it && o.id.length > it.id.length && o.id.includes(it.id)));
  };
  const openTickets = Object.values(stateDoc.tickets ?? {}).filter((t) => t.status !== "closed");
  const openGoals = Object.values(continuityDoc.goals).filter((g) => g.status !== "cancelled");
  const openTopics = Object.values(stateDoc.topics ?? {})
    .filter((tp): tp is P.TopicSummary => Boolean(tp && tp.id !== "root" && tp.deletedAt === undefined && !tp.archived && !tp.archivedFromRoot));
  const explicitPrefixed = [...text.matchAll(/\b(ticket|goal|topic):([A-Za-z0-9_.-]+)(?![A-Za-z0-9_.-])/giu)];
  if (explicitPrefixed.length > 1) return undefined;
  const mTickets = matchIds(openTickets), mGoals = !mTickets.length ? matchIds(openGoals) : [];
  const mTopics = !mTickets.length && !mGoals.length ? matchIds(openTopics) : [];
  if (mTickets.length > 1 || mGoals.length > 1 || mTopics.length > 1) return undefined;
  const mTicket = mTickets[0], mGoal = mGoals[0], mTopic = mTopics[0];
  const topicOfTicket = (t: P.TicketRecord) => t.originTopicId ?? (t.originConversationId !== undefined ? stateDoc.conversationToTopic?.[String(t.originConversationId)] : undefined) ?? "root";
  let targetSpec: { targetKey: string; kind: "ticket" | "goal" | "topic"; topicId: string } | undefined;
  if (explicitPrefixed.length === 1) {
    const pKind = explicitPrefixed[0]![1]!.toLowerCase() as "ticket" | "goal" | "topic";
    const pId = explicitPrefixed[0]![2]!;
    if (pKind === "topic") targetSpec = { targetKey: `topic:${pId}`, kind: "topic", topicId: pId };
    else if (pKind === "goal") {
      const g = resolveGoalInContinuityDoc(continuityDoc, pId);
      if (g) targetSpec = { targetKey: `goal:${g.id}`, kind: "goal", topicId: g.topicId };
    } else {
      const t = stateDoc.tickets?.[pId];
      if (t) targetSpec = { targetKey: `ticket:${t.id}`, kind: "ticket", topicId: topicOfTicket(t) };
    }
  } else if (mTicket) targetSpec = { targetKey: `ticket:${mTicket.id}`, kind: "ticket", topicId: topicOfTicket(mTicket) };
  else if (mGoal) targetSpec = { targetKey: `goal:${mGoal.id}`, kind: "goal", topicId: mGoal.topicId };
  else if (mTopic && /(?:话题|会话|群聊|私聊|\btopic\b)/iu.test(text)) {
    targetSpec = { targetKey: `topic:${mTopic.id}`, kind: "topic", topicId: mTopic.id };
  } else {
    const noCode = text.replace(/```[\s\S]*?```/g, " ").replace(/(?:^|\n)\s*>[^\n]*/g, " ").replace(/`[^`]*`/g, " ").trim();
    const allAgents = [
      { id: "kulo", aliases: [...new Set(["kulo", stateDoc.workspaceAgents?.kulo?.name ?? "Kulo"].filter(Boolean))] },
      ...Object.values(stateDoc.workspaceAgents ?? {})
        .filter((a): a is NonNullable<typeof a> => Boolean(a && a.id !== "kulo" && a.enabled !== false))
        .map((a) => ({ id: a.id, aliases: [...new Set([a.id, a.name].filter(Boolean))] })),
    ];
    const ownerMentions = allAgents.filter((c) =>
      c.id !== "kulo" && c.id !== targetAgentId
      && c.aliases.some((a) => new RegExp(`(?<![A-Za-z0-9_:-])${esc(a)}(?![A-Za-z0-9_-])`, "iu").test(noCode)));
    const allWork: KnownWorkTransferTarget[] = [
      ...openTickets.filter((t) => t.status !== "stopped").map((t) => {
        const tid = topicOfTicket(t);
        return { kind: "ticket" as const, id: t.id, topicId: tid, ownerId: t.memberExecution?.memberId ?? directMemberOfTopic(stateDoc, tid), title: t.title };
      }),
      ...openGoals.filter((g) => g.status !== "completed").map((g) => ({
        kind: "goal" as const, id: g.id, topicId: g.topicId, ownerId: g.owner, title: g.assistantDistillation,
      })),
    ];
    const scopedPool = ownerMentions.length === 1
      ? allWork.filter((w) => w.ownerId === ownerMentions[0]!.id || (stateDoc.workspaceAgents?.[ownerMentions[0]!.id]?.topicId && w.topicId === stateDoc.workspaceAgents?.[ownerMentions[0]!.id]?.topicId))
      : (caller.topicId !== "root" ? allWork.filter((w) => w.topicId === caller.topicId) : allWork);
    const hasGoalWord = /(?:目标|\bgoal\b)/iu.test(noCode) && !/(?:工单|任务|\bticket\b|\btask\b)/iu.test(noCode);
    const hasTicketWord = /(?:工单|\bticket\b)/iu.test(noCode) && !/(?:目标|\bgoal\b)/iu.test(noCode);
    const narrow = (items: readonly KnownWorkTransferTarget[]) =>
      hasGoalWord ? items.filter((w) => w.kind === "goal") : hasTicketWord ? items.filter((w) => w.kind === "ticket") : [...items];
    const rawHits = extractTargetPhraseHits(noCode, scopedPool, { agentAliases: allAgents.flatMap((c) => c.aliases) });
    const phraseHits = rawHits.length > 1 ? narrow(rawHits) : rawHits;
    if (phraseHits.length === 1) {
      const hit = phraseHits[0]!;
      targetSpec = { targetKey: `${hit.kind}:${hit.id}`, kind: hit.kind, topicId: hit.topicId };
    } else if (!phraseHits.length && caller.topicId !== "root"
        && /(?:(?:接手|接管|全权负责|负责|盯(?:一下|着|紧|好)?|跟进|监督)\s*(?:这个|该|整个|此|当前)\s*(?:话题|会话)|\b(?:take\s+over|supervise|own)\s+(?:this|current)\s+(?:topic|conversation)\b)/iu.test(noCode)) {
      targetSpec = { targetKey: `topic:${caller.topicId}`, kind: "topic", topicId: caller.topicId };
    } else if (!phraseHits.length && hasUnconflictedDeicticTransferRef(text, {
      agentAliases: allAgents.flatMap((c) => c.aliases),
      namedOwnerAliases: ownerMentions.length === 1 ? ownerMentions[0]!.aliases : undefined,
    })) {
      const cands = narrow(scopedPool);
      if (cands.length === 1) {
        targetSpec = { targetKey: `${cands[0]!.kind}:${cands[0]!.id}`, kind: cands[0]!.kind, topicId: cands[0]!.topicId };
      }
    }
    if (!targetSpec && (mode === "owner" || targetAgentId !== caller.callerId || namedMembers.length > 0 || /@\s*kulo(?![A-Za-z0-9_-])/iu.test(text))) {
      throw new KuloHttpError(409, "unmatched_transfer_target", "用户原话未指定匹配的目标 ID、明确当前任务指代词或正向匹配标题，拒绝盲目移交无关工单。");
    }
  }
  if (!targetSpec) return undefined;
  return transferWorkAuthorityInTx(tx, { caller, ...targetSpec, mode, targetAgentId, grantedByEntryId: Number(userEntry.id), now });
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
  const [state, assistantDoc, continuityDoc, handoffDoc, freshDelivery, settingsDoc, personalDoc] = await Promise.all([
    tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(WorkContinuityDoc),
    tx.doc(WorkHandoffDoc), tx.doc(ProactiveDeliveryDoc), tx.doc(KuloSettingsDoc), tx.doc(PersonalityDoc),
  ]);
  const mappedTid = state.conversationToTopic?.[String(opts.cid)] ?? "root";
  const pendingAttach = !opts.scoped
    ? selectPendingAttachNext(freshDelivery, opts.cid, opts.projectScope, opts.redact, state, settingsDoc?.model, {
        assistantDoc, personalityDoc: personalDoc, projectId: state.topics?.[mappedTid]?.projectId ?? null,
      })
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
  obligationId?: string; sourceEventIds?: string[];
  onKuloBackstageWake?: (event: KuloBackstageWakeEvent) => OwnerWakeCallbackResult;
  onMemberImmediateWake?: (instruction: MemberImmediateWakeInstruction) => OwnerWakeCallbackResult;
  deferCallbacks?: boolean;
}

export interface ExecuteWorkHandoffResult {
  disposition: HandoffDisposition; digestedEntry?: WorkMaintenanceLogEntry; suppressedAsDigested?: boolean;
  suppressedByPreferences?: boolean; suppressionReason?: string;
  attachedItem?: PrivateAttachNextItem;
  wakeMode?: "kulo_backstage" | "member_immediate" | "member_deferred" | "suppressed_ping_pong";
  woke?: boolean; pendingDispatch?: boolean; alreadyDispatched?: boolean; idempotencyKey?: string;
  dispatchedSummary?: string;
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
    const hasTopics = Boolean(stateDoc.topics && Object.keys(stateDoc.topics).length > 0);
    const mappedTid = input.conversationId !== undefined ? stateDoc.conversationToTopic?.[String(input.conversationId)] : undefined;
    if (input.topicId !== undefined && mappedTid !== undefined && input.topicId !== mappedTid) {
      throw scheduleAuthorityDenied("attach_next 传入的 topicId 与 conversationId 会话映射冲突，禁止跨会话写入。");
    }
    const topicId = input.topicId ?? mappedTid ?? "root";
    const topic = stateDoc.topics?.[topicId], conversationId = input.conversationId ?? topic?.conversationId ?? 1;
    if (hasTopics && (!topic || topic.deletedAt !== undefined || topic.archived || topic.archivedFromRoot || Number(topic.conversationId) !== Number(conversationId))) {
      throw scheduleAuthorityDenied("attach_next 目标会话不存在、已归档或与 conversationId 映射不一致。");
    }
    const resolvedScope = input.projectScope !== undefined ? input.projectScope : (topic?.projectId ? projectScope(topic, projectsDoc) : null);
    const attachedItem = await enqueuePrivateAttachNextInTx(tx, {
      id: input.id, conversationId, topicId, summary: safeSummary,
      why: input.why ? sanitizeText(input.why, 300, input.redact) : undefined,
      projectScope: resolvedScope, deliveryRecordKey: input.deliveryKey,
      sourceApp: input.sourceApp, sourceEventIds: input.sourceEventIds,
      situationId: input.situationId, authEpoch: input.expectedAuthEpoch, createdAt: now,
    });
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
    const preGoal = (input.targetKind === "goal" || input.targetKey?.startsWith("goal:"))
      ? resolveGoalInContinuityDoc(continuityDoc, input.targetKey)
      : (input.targetKey ? continuityDoc.goals[input.targetKey] : undefined);
    assertNotBackupRestoreFrozen(isOwnerWakeBackupFrozenInDocs(continuityDoc, stateDoc, handoffDoc, {
      wakeKey: input.key, targetKey: input.targetKey, targetKind: input.targetKind,
      topicId: input.topicId, ownerId: input.ownerId, goal: preGoal,
    }));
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

    const isGoalTarget = input.targetKind === "goal" || Boolean(input.targetKey?.startsWith("goal:"));
    const strippedTicketId = input.targetKey?.replace(/^ticket:/, "");
    const targetTicket = (!isGoalTarget && input.targetKind !== "topic" && strippedTicketId) ? stateDoc.tickets?.[strippedTicketId] : undefined;
    const grant = (targetTicket && input.targetKind !== "goal" && input.targetKind !== "topic")
      ? findTicketWorkGrant(handoffDoc, targetTicket)
      : lookupGrantAlias(handoffDoc, input.targetKey, input.targetKind)?.grant;
    const grantValid = isWorkGrantLiveInDocs(handoffDoc, stateDoc, asstDoc, grant);
    const targetGoal = isGoalTarget ? resolveGoalInContinuityDoc(continuityDoc, input.targetKey) : (input.targetKey ? continuityDoc.goals[input.targetKey] : undefined);
    if (isGoalTarget && (!targetGoal || targetGoal.status === "cancelled")) throw scheduleAuthorityDenied("目标 Goal 不存在或已取消，拒绝唤醒。");
    assertNotBackupRestoreFrozen(isOwnerWakeBackupFrozenInDocs(continuityDoc, stateDoc, handoffDoc, {
      wakeKey: input.key, targetKey: grant?.targetKey ?? input.targetKey, targetKind: input.targetKind ?? grant?.kind,
      topicId: grant?.topicId ?? targetGoal?.topicId ?? input.topicId, ownerId: input.ownerId, goal: targetGoal,
    }));
    if (targetGoal && (!isGoalWorkAuthorityLiveInDocs(handoffDoc, stateDoc, asstDoc, targetGoal)
        || (grant && (!grantValid || grant.generation !== targetGoal.generation || grant.ownerId !== targetGoal.owner)))) {
      throw scheduleAuthorityDenied("Goal 控制权状态或授权指纹已过期，拒绝推进唤醒。");
    }
    if (input.expectedAuthEpoch && ((grant && (!grantValid || grant.authEpoch !== input.expectedAuthEpoch))
        || (!grant && (!targetGoal || targetGoal.authEpoch !== input.expectedAuthEpoch)))) {
      throw scheduleAuthorityDenied("工作负责人授权代次已过期，拒绝旧代次唤醒。");
    }
    if (input.expectedGeneration !== undefined && ((grant && grant.generation !== input.expectedGeneration)
        || (targetGoal && targetGoal.generation !== input.expectedGeneration))) {
      throw scheduleAuthorityDenied("工作控制权代次已过期，拒绝旧代次唤醒。");
    }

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
      const boundKuloKey = grant?.targetKey ?? input.targetKey;
      const boundKuloKind = input.targetKind ?? grant?.kind;
      const boundKuloEpoch = grant?.authEpoch ?? targetGoal?.authEpoch;
      const seedBackstageEvent: KuloBackstageWakeEvent = compact({
        idempotencyKey, key: input.key, generation: wakeGen, ownerId: "kulo" as const, fromAgentId,
        summary: safeSummary, priority: Boolean(input.priority), targetKey: boundKuloKey,
        targetKind: boundKuloKind, authEpoch: boundKuloEpoch, at: now,
      });
      const reg = registerOrReusePendingWakeInDoc(handoffDoc, {
        idempotencyKey, receiptId: input.id?.trim() || `wake-kulo-${now}-${Math.random().toString(36).slice(2, 8)}`,
        key: input.key, generation: wakeGen, mode: "kulo_backstage", ownerId: "kulo", fromAgentId, summary: safeSummary,
        priority: Boolean(input.priority), targetKey: boundKuloKey,
        targetKind: boundKuloKind, authEpoch: boundKuloEpoch, backstageEvent: seedBackstageEvent, createdAt: now,
      });
      const persistedSummary = reg.record.summary || safeSummary;
      if (reg.alreadyDispatched) {
        return compact({ disposition: "wake_owner" as const, wakeMode: "kulo_backstage" as const, woke: true, alreadyDispatched: true, idempotencyKey, dispatchedSummary: persistedSummary, ...owedPatch });
      }
      if (!input.deferCallbacks && input.onKuloBackstageWake) {
        const cbOk = await input.onKuloBackstageWake(reg.record.backstageEvent ?? seedBackstageEvent);
        if (cbOk === false) {
          return compact({ disposition: "wake_owner" as const, wakeMode: "kulo_backstage" as const, woke: false, pendingDispatch: true, idempotencyKey, dispatchedSummary: persistedSummary, wakeReceipt: reg.wakeReceipt, ...owedPatch });
        }
        await confirmOwnerWakeDispatchedInTx(tx, idempotencyKey, now);
        return compact({ disposition: "wake_owner" as const, wakeMode: "kulo_backstage" as const, woke: true, idempotencyKey, dispatchedSummary: persistedSummary, wakeReceipt: reg.wakeReceipt, ...owedPatch });
      }
      return compact({ disposition: "wake_owner" as const, wakeMode: "kulo_backstage" as const, woke: false, pendingDispatch: true, idempotencyKey, dispatchedSummary: persistedSummary, wakeReceipt: reg.wakeReceipt, ...owedPatch });
    }

    const { recipientTopicId, recipientTopic } = resolveMemberRecipientTopic(stateDoc, effectiveOwnerId, input.topicId, input.conversationId);
    if (!input.caller) throw scheduleAuthorityDenied("跨成员唤醒缺少发起方身份上下文。");

    const authTopicId = grant?.topicId ?? targetGoal?.topicId ?? targetTicket?.originTopicId ?? recipientTopicId;
    const targetSpec: CrossAgentWorkTarget = {
      targetKey: grant?.targetKey ?? (targetGoal ? `goal:${targetGoal.id}` : input.targetKey),
      kind: input.targetKind ?? grant?.kind ?? (targetGoal ? "goal" : "ticket"),
      topicId: authTopicId,
      projectId: grant?.projectId !== undefined ? grant.projectId : (targetGoal?.projectId !== undefined ? targetGoal.projectId : (recipientTopic.projectId ?? null)),
      ownerId: grantValid && grant ? grant.ownerId : (targetGoal?.owner ?? effectiveOwnerId),
      supervisors: grantValid && grant ? grant.supervisors : targetGoal?.supervisors,
      generation: grantValid && grant ? grant.generation : targetGoal?.generation,
      delegatedById: input.delegatedById,
      directMemberId: directMemberOfTopic(stateDoc, authTopicId) ?? effectiveOwnerId,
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
      const seedInstruction: MemberImmediateWakeInstruction = compact({
        idempotencyKey, key: input.key, generation: wakeGen,
        targetAgentId: effectiveOwnerId, conversationId, topicId: recipientTopicId,
        projectScope: resolvedScope, fromAgentId, summary: safeSummary, priority: true as const,
        authEpoch: boundEpoch, targetKey: boundTargetKey, targetKind: targetSpec.kind,
      });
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
      const persistedSummary = wakeInstruction.summary || reg.record.summary || safeSummary;
      if (reg.alreadyDispatched) {
        return compact({ disposition: "wake_owner" as const, wakeMode: "member_immediate" as const, woke: true, alreadyDispatched: true, idempotencyKey, dispatchedSummary: persistedSummary, wakeInstruction, ...owedPatch });
      }
      if (!input.deferCallbacks && input.onMemberImmediateWake) {
        const cbOk = await input.onMemberImmediateWake(wakeInstruction);
        if (cbOk === false) {
          return compact({ disposition: "wake_owner" as const, wakeMode: "member_immediate" as const, woke: false, pendingDispatch: true, idempotencyKey, dispatchedSummary: persistedSummary, wakeReceipt: reg.wakeReceipt, wakeInstruction, ...owedPatch });
        }
        await confirmOwnerWakeDispatchedInTx(tx, idempotencyKey, now);
        return compact({ disposition: "wake_owner" as const, wakeMode: "member_immediate" as const, woke: true, idempotencyKey, dispatchedSummary: persistedSummary, wakeReceipt: reg.wakeReceipt, wakeInstruction, ...owedPatch });
      }
      return compact({ disposition: "wake_owner" as const, wakeMode: "member_immediate" as const, woke: false, pendingDispatch: true, idempotencyKey, dispatchedSummary: persistedSummary, wakeReceipt: reg.wakeReceipt, wakeInstruction, ...owedPatch });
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
  const [stateDoc, deliveryDoc, asstDoc] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(ProactiveDeliveryDoc), tx.doc(AssistantDoc)]);
  ensureProactiveDeliveryState(deliveryDoc);
  if (input.commitmentId !== undefined && !continuityDoc.commitments[input.commitmentId]) {
    throw new KuloHttpError(404, "commitment_not_found", "指定的承诺记录不存在。");
  }
  const explicitCommitment = input.commitmentId ? continuityDoc.commitments[input.commitmentId] : undefined;
  const activeCommitments = Object.values(continuityDoc.commitments).filter((c) => c.status !== "cancelled");
  const passedRec = input.deliveryKey ? deliveryDoc.records[input.deliveryKey] : undefined;
  const directKeyCommit = !explicitCommitment && !input.deliveryKey
    ? activeCommitments.find((c) => c.deliveryRecordKey === input.key || c.id === input.key)
    : undefined;
  const targetTopicId = input.target ?? input.topicId ?? explicitCommitment?.topicId
    ?? passedRec?.target ?? deliveryDoc.records[input.key]?.target ?? directKeyCommit?.topicId ?? "root";
  const hasTopics = Boolean(stateDoc.topics && Object.keys(stateDoc.topics).length > 0);
  const targetTopic = stateDoc.topics?.[targetTopicId];
  const conversationId = input.conversationId ?? targetTopic?.conversationId
    ?? explicitCommitment?.conversationId ?? passedRec?.conversationId ?? directKeyCommit?.conversationId ?? 1;
  if (hasTopics && (!targetTopic || targetTopic.deletedAt !== undefined || targetTopic.archived || targetTopic.archivedFromRoot || Number(targetTopic.conversationId) !== Number(conversationId))) {
    throw scheduleAuthorityDenied("交付目标会话不存在、已归档或与 conversationId 不匹配，拒绝跨会话结清。");
  }
  if (explicitCommitment) {
    const expCid = stateDoc.topics?.[explicitCommitment.topicId]?.conversationId ?? explicitCommitment.conversationId;
    if (explicitCommitment.topicId !== targetTopicId || explicitCommitment.conversationId !== conversationId || expCid !== conversationId) {
      throw new KuloHttpError(409, "unverified_commitment_fulfillment", "交付目标会话与承诺所属会话不一致，严禁跨会话结清承诺。");
    }
  }

  // Canonical single-obligation selector resolution (MF-08 #08: reject conflicting selectors, forbid union rebinding):
  const commitsByDeliveryKey = (dk: string) => activeCommitments.filter((c) => c.deliveryRecordKey === dk);
  const commitsByObligation = (obl: string) => activeCommitments.filter((c) => {
    const r = c.deliveryRecordKey ? deliveryDoc.records[c.deliveryRecordKey] : undefined;
    return Boolean(r && resolveDeliveryObligationId(r) === obl);
  });
  interface ObligationSelectorBinding {
    source: "commitmentId" | "deliveryKey" | "wakeId" | "obligationId" | "key";
    obligationId?: string; wakeId?: string; deliveryKey?: string; commitmentIds: string[]; topicId?: string;
  }
  const selectorBindings: ObligationSelectorBinding[] = [];
  const boundRecOfExplicit = explicitCommitment?.deliveryRecordKey ? deliveryDoc.records[explicitCommitment.deliveryRecordKey] : undefined;
  const boundOblOfExplicit = boundRecOfExplicit ? resolveDeliveryObligationId(boundRecOfExplicit) : undefined;
  if (explicitCommitment) {
    selectorBindings.push({
      source: "commitmentId",
      obligationId: boundOblOfExplicit ?? (explicitCommitment.deliveryRecordKey ? `dkey:${explicitCommitment.deliveryRecordKey}` : undefined),
      wakeId: boundRecOfExplicit?.wakeId,
      deliveryKey: explicitCommitment.deliveryRecordKey,
      commitmentIds: [explicitCommitment.id],
      topicId: explicitCommitment.topicId,
    });
  }
  if (input.deliveryKey !== undefined) {
    const dk = input.deliveryKey.trim();
    const wkFromDk = passedRec ? passedRec.wakeId : (dk.includes(":") ? dk.split(":")[0] : undefined);
    const dkTarget = passedRec?.target ?? targetTopicId;
    const obl = passedRec ? resolveDeliveryObligationId(passedRec) : (wkFromDk ? `obl:wake:${dkTarget}:${wkFromDk}` : `dkey:${dk}`);
    const cIds = [...new Set([...commitsByDeliveryKey(dk), ...commitsByObligation(obl)].map((c) => c.id))];
    selectorBindings.push({ source: "deliveryKey", obligationId: obl, wakeId: wkFromDk, deliveryKey: dk, commitmentIds: cIds, topicId: passedRec?.target });
  }
  if (input.wakeId !== undefined) {
    const wk = input.wakeId.trim();
    const wRecs = Object.values(deliveryDoc.records).filter((r) => r.target === targetTopicId && r.wakeId === wk && r.reviewOutcome !== "cancelled");
    const wRec = (input.generation !== undefined ? deliveryDoc.records[proactiveDeliveryKey(wk, targetTopicId, input.generation)] : undefined)
      ?? wRecs.sort((a, b) => b.generation - a.generation)[0];
    const obl = wRec ? resolveDeliveryObligationId(wRec)
      : resolveDeliveryObligationId({ obligationId: input.obligationId, target: targetTopicId, wakeId: wk, sourceEventIds: input.sourceEventIds });
    const cIds = [...new Set([
      ...activeCommitments.filter((c) => Boolean(c.deliveryRecordKey && (wRecs.some((r) => r.key === c.deliveryRecordKey) || c.deliveryRecordKey.startsWith(`${wk}:${targetTopicId}:`)))),
      ...commitsByObligation(obl),
    ].map((c) => c.id))];
    selectorBindings.push({ source: "wakeId", obligationId: obl, wakeId: wk, deliveryKey: wRec?.key, commitmentIds: cIds, topicId: targetTopicId });
  }
  if (input.obligationId !== undefined) {
    const oid = input.obligationId.trim();
    const oRec = Object.values(deliveryDoc.records)
      .filter((r) => r.target === targetTopicId && r.reviewOutcome !== "cancelled" && resolveDeliveryObligationId(r) === oid)
      .sort((a, b) => b.generation - a.generation)[0];
    const cIds = [...new Set(commitsByObligation(oid).map((c) => c.id))];
    selectorBindings.push({ source: "obligationId", obligationId: oid, wakeId: oRec?.wakeId, deliveryKey: oRec?.key, commitmentIds: cIds, topicId: oRec?.target });
  }
  const rawKey = input.key.trim();
  const keyRecDirect = deliveryDoc.records[rawKey];
  const keyDirectDkCommits = activeCommitments.filter((c) => c.deliveryRecordKey === rawKey);
  if (keyRecDirect || keyDirectDkCommits.length > 0) {
    const dObl = keyRecDirect ? resolveDeliveryObligationId(keyRecDirect) : `dkey:${rawKey}`;
    const dWake = keyRecDirect?.wakeId ?? (rawKey.includes(":") ? rawKey.split(":")[0] : undefined);
    const dCIds = [...new Set([...keyDirectDkCommits, ...commitsByObligation(dObl)].map((c) => c.id))];
    selectorBindings.push({ source: "key", obligationId: dObl, wakeId: dWake, deliveryKey: rawKey, commitmentIds: dCIds, topicId: keyRecDirect?.target ?? keyDirectDkCommits[0]?.topicId });
  }
  const wakeSearchTopics = (input.target === undefined && input.topicId === undefined)
    ? [...new Set([targetTopicId, ...Object.values(deliveryDoc.records).filter((r) => r.wakeId === rawKey && r.reviewOutcome !== "cancelled").map((r) => r.target)])]
    : [targetTopicId];
  for (const wTid of wakeSearchTopics) {
    const keyWakeRecs = Object.values(deliveryDoc.records).filter((r) => r.target === wTid && r.wakeId === rawKey && r.reviewOutcome !== "cancelled");
    const keyWakeGenExists = Boolean(deliveryDoc.generations?.[`${rawKey}:${wTid}`]);
    const keyWakePrefixCommits = activeCommitments.filter((c) =>
      Boolean(c.deliveryRecordKey && (keyWakeRecs.some((r) => r.key === c.deliveryRecordKey) || c.deliveryRecordKey.startsWith(`${rawKey}:${wTid}:`))));
    if (keyWakeRecs.length > 0 || keyWakeGenExists || keyWakePrefixCommits.length > 0) {
      const keyWakeRec = keyWakeRecs.sort((a, b) => b.generation - a.generation)[0];
      const wakeObls = keyWakeRecs.length ? [...new Set(keyWakeRecs.map((r) => resolveDeliveryObligationId(r)))] : [`obl:wake:${wTid}:${rawKey}`];
      for (const wObl of wakeObls) {
        const wCIds = [...new Set([...keyWakePrefixCommits, ...commitsByObligation(wObl)].map((c) => c.id))];
        selectorBindings.push({ source: "key", obligationId: wObl, wakeId: rawKey, deliveryKey: keyWakeRec?.key ?? keyWakePrefixCommits[0]?.deliveryRecordKey, commitmentIds: wCIds, topicId: keyWakeRec?.target ?? wTid });
      }
    }
  }
  const keyIdCommit = continuityDoc.commitments[rawKey];
  if (keyIdCommit && keyIdCommit.status !== "cancelled") {
    const idRec = keyIdCommit.deliveryRecordKey ? deliveryDoc.records[keyIdCommit.deliveryRecordKey] : undefined;
    const cObl = keyIdCommit.deliveryRecordKey
      ? (idRec ? resolveDeliveryObligationId(idRec) : `dkey:${keyIdCommit.deliveryRecordKey}`)
      : `obl:commit:${keyIdCommit.topicId}:${keyIdCommit.id}`;
    selectorBindings.push({ source: "key", obligationId: cObl, wakeId: idRec?.wakeId, deliveryKey: keyIdCommit.deliveryRecordKey, commitmentIds: [keyIdCommit.id], topicId: keyIdCommit.topicId });
  }

  const distinctObls = new Set(selectorBindings.map((b) => b.obligationId).filter((v): v is string => Boolean(v)));
  const distinctWakes = new Set(selectorBindings.map((b) => b.wakeId).filter((v): v is string => Boolean(v)));
  const distinctTopics = new Set(selectorBindings.filter((b) => b.source !== "deliveryKey").map((b) => b.topicId).filter((v): v is string => Boolean(v)));
  const matchedCommitIdSet = new Set(selectorBindings.flatMap((b) => b.commitmentIds));
  if (distinctObls.size > 1 || distinctWakes.size > 1 || distinctTopics.size > 1
      || (distinctTopics.size === 1 && !distinctTopics.has(targetTopicId))
      || (selectorBindings.length > 1 && matchedCommitIdSet.size > 1)) {
    throw new KuloHttpError(409, "conflicting_obligation_selector", "传入的交付选择器指向多笔不同义务或承诺，严禁并集改绑与跨义务核销。");
  }
  if (explicitCommitment && !explicitCommitment.deliveryRecordKey) {
    if (input.deliveryKey && passedRec?.deliveryStatus === "published") {
      throw new KuloHttpError(409, "conflicting_obligation_selector", "指定的 deliveryKey 已结清，禁止跨承诺复用凭据。");
    }
    if (input.wakeId) {
      const candGen = deliveryDoc.generations?.[`${input.wakeId}:${targetTopicId}`];
      const candRec = candGen ? deliveryDoc.records[proactiveDeliveryKey(input.wakeId, targetTopicId, candGen)] : undefined;
      if (candRec?.deliveryStatus === "published") {
        throw new KuloHttpError(409, "conflicting_obligation_selector", "指定的 wakeId 已结清，禁止跨承诺复用凭据。");
      }
    }
  }

  const scopedCommitments = explicitCommitment
    ? [explicitCommitment]
    : [...matchedCommitIdSet]
        .map((id) => continuityDoc.commitments[id])
        .filter((c): c is NonNullable<typeof c> => {
          if (!c) return false;
          const expCid = stateDoc.topics?.[c.topicId]?.conversationId ?? c.conversationId;
          return c.topicId === targetTopicId && c.conversationId === conversationId && expCid === conversationId;
        });
  const ruleIds = input.ruleIds ?? [], effectivePreExistingOwed = Boolean(input.preExistingOwed || scopedCommitments.some(isCommitmentOwed));
  const track = input.track ?? classifyProactiveTrack({ matchedRuleCount: ruleIds.length, isCritical: input.isCritical, requested: Boolean(input.requested || effectivePreExistingOwed) });
  if (track === "unrequested" && !effectivePreExistingOwed && !input.supersedesDigested && isMaintenanceRecordDigested(handoffDoc, input.key)) {
    return { disposition: "deliver", suppressedAsDigested: true };
  }

  const pubRef = input.publicationRef?.trim();
  const resolvedWakeFromSelectors = [...distinctWakes][0];
  const logicalWakeId = input.wakeId ?? resolvedWakeFromSelectors ?? input.key;
  const latestGen = deliveryDoc.generations?.[`${logicalWakeId}:${targetTopicId}`];
  const latestKey = latestGen ? proactiveDeliveryKey(logicalWakeId, targetTopicId, latestGen) : undefined;
  const latestRec = latestKey ? deliveryDoc.records[latestKey] : undefined;
  const canReuse = (k: string | undefined) => {
    const r = k ? deliveryDoc.records[k] : undefined;
    return Boolean(r && r.target === targetTopicId && r.conversationId === conversationId && r.supersededAt === undefined && r.reviewOutcome !== "cancelled");
  };
  if (input.deliveryKey && deliveryDoc.records[input.deliveryKey] && !canReuse(input.deliveryKey)) {
    throw new KuloHttpError(409, "unverified_commitment_fulfillment", "指定 deliveryKey 与目标会话不匹配或已被取代。");
  }
  const reusableKey = input.generation === undefined
    ? ([input.deliveryKey, latestRec && latestRec.reviewOutcome !== "failed" && latestRec.reviewOutcome !== "uncertain" ? latestKey : undefined,
        ...(!input.wakeId ? scopedCommitments.map((c) => c.deliveryRecordKey) : [])].find(canReuse))
    : (canReuse(proactiveDeliveryKey(logicalWakeId, targetTopicId, input.generation))
        ? proactiveDeliveryKey(logicalWakeId, targetTopicId, input.generation) : undefined);

  const existingDelivery = reusableKey ? deliveryDoc.records[reusableKey] : undefined;
  const scopedOblSet = new Set(scopedCommitments.map((c) => {
    const r = c.deliveryRecordKey ? deliveryDoc.records[c.deliveryRecordKey] : undefined;
    return c.deliveryRecordKey ? (r ? resolveDeliveryObligationId(r) : `dkey:${c.deliveryRecordKey}`) : `obl:commit:${c.topicId}:${c.id}`;
  }));
  if (scopedOblSet.size > 1 || (!explicitCommitment && existingDelivery && scopedCommitments.some((c) => !c.deliveryRecordKey))) {
    throw new KuloHttpError(409, "conflicting_obligation_selector", "待同步承诺集合包含多笔独立义务或与既有交付记录冲突，禁止跨义务合并核销。");
  }
  const hasPriorGeneration = Boolean(
    latestRec || (input.generation !== undefined && input.generation > 1)
    || scopedCommitments.some((c) => Boolean(c.deliveryRecordKey && (!existingDelivery || c.deliveryRecordKey !== existingDelivery.key))),
  );
  let curLatestEid: number | undefined;
  if (!existingDelivery && hasPriorGeneration && typeof tx.latestEntryId === "function" && conversationId > 0) {
    try { curLatestEid = Number((await tx.latestEntryId(conversationId as ConversationId)) ?? 0); } catch { curLatestEid = undefined; }
  }
  const floorCands = [
    existingDelivery?.createdAt,
    ...(!existingDelivery && hasPriorGeneration ? [now] : []),
    ...scopedCommitments.map((c) => c.recordedAt),
  ].filter((v): v is number => typeof v === "number" && v > 0);
  const baseCands = [
    existingDelivery?.baselineEntryId,
    ...(!existingDelivery && hasPriorGeneration && curLatestEid !== undefined ? [curLatestEid] : []),
    ...scopedCommitments.map((c) => c.baselineEntryId),
  ].filter((v): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0);
  const minCreatedAt = floorCands.length ? Math.max(...floorCands) : undefined;
  const baselineEntryId = baseCands.length ? Math.max(...baseCands) : undefined;
  const plannedGen = existingDelivery
    ? existingDelivery.generation
    : (input.generation ?? Math.max(0, latestGen ?? 0) + 1);
  const plannedKey = existingDelivery?.key ?? proactiveDeliveryKey(logicalWakeId, targetTopicId, plannedGen);
  const plannedRequestId = existingDelivery
    ? existingDelivery.requestId
    : bindProactiveRequestIdToGeneration(
        input.requestId ?? `kulo:handoff:${logicalWakeId}:${plannedGen}`,
        logicalWakeId, targetTopicId, plannedGen, Object.values(deliveryDoc.records), plannedKey,
      );
  const isRealPublished = await verifyRealPublicationOrReceiptInTx(tx, {
    conversationId, targetTopicId, publicationRef: pubRef, deliveryRecord: existingDelivery,
    deliveryKey: existingDelivery?.key ?? input.deliveryKey ?? plannedKey, obligationId: input.obligationId ?? existingDelivery?.obligationId,
    wakeId: logicalWakeId, requestId: plannedRequestId, generation: plannedGen,
    commitmentId: input.commitmentId ?? (scopedCommitments.length === 1 ? scopedCommitments[0]!.id : undefined),
    minCreatedAt, baselineEntryId, claim: true,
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

  const allocGen = reusableKey
    ? deliveryDoc.records[reusableKey]!.generation
    : (input.generation ?? await allocateProactiveGenerationInTx(tx, logicalWakeId, targetTopicId));
  let deliveryRecord = reusableKey ? deliveryDoc.records[reusableKey]! : await admitProactiveDeliveryInTx(tx, {
    wakeId: logicalWakeId, target: targetTopicId, conversationId,
    generation: allocGen,
    obligationId: input.obligationId, baselineEntryId, sourceEventIds: input.sourceEventIds,
    track, situationId: input.situationId ?? input.key, situationKey: input.situationKey ?? input.key,
    sourceApp: input.sourceApp ?? "kulo:handoff", sourceLabel: input.sourceLabel ?? "Kulo",
    title: sanitizeText(input.title ?? input.key, 160, input.redact), summary: safeSummary,
    isCritical: input.isCritical, preExistingOwed: effectivePreExistingOwed, ruleIds,
    publicationRef: isRealPublished ? pubRef : undefined,
    requestId: input.requestId ?? `kulo:handoff:${logicalWakeId}:${allocGen}`,
    reviewOutcome: input.reviewOutcome ?? (!isRealPublished && requestedDeliveryStatus === "owed" ? "pending" : "publish_requested"),
    disposition: "deliver", deliveryStatus: requestedDeliveryStatus, createdAt: now, updatedAt: now,
  });
  if (isRealPublished && deliveryRecord.deliveryStatus !== "published") {
    deliveryRecord = (await settleProactiveDeliveryInTx(tx, deliveryRecord.key, {
      reviewOutcome: "publish_requested", disposition: "deliver", deliveryStatus: "published", publicationRef: pubRef, now,
    })) ?? deliveryRecord;
  }
  const preservedCommitmentIds: string[] = [], syncedCommitmentIds: string[] = [];
  for (const c of scopedCommitments) {
    if (c.status === "cancelled") continue;
    if (c.deliveryRecordKey && c.deliveryRecordKey !== deliveryRecord.key) {
      const prevRec = deliveryDoc.records[c.deliveryRecordKey];
      if (!prevRec || resolveDeliveryObligationId(prevRec) !== resolveDeliveryObligationId(deliveryRecord)
          || prevRec.wakeId !== deliveryRecord.wakeId || prevRec.target !== deliveryRecord.target) {
        throw new KuloHttpError(409, "conflicting_obligation_selector", "禁止将已绑定承诺跨义务改绑到其他交付记录。");
      }
    }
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
  const leaseRes = await dispatchPendingOwnerWakeWithLease(harness, res.idempotencyKey, {
    onKuloBackstageWake: input.onKuloBackstageWake,
    onMemberImmediateWake: input.onMemberImmediateWake,
    now: () => now,
  }, ctx);
  if (leaseRes.outcome === "dispatched" || leaseRes.outcome === "already_dispatched") {
    const { pendingDispatch: _p, ...settled } = res;
    return compact({
      ...settled,
      woke: true,
      alreadyDispatched: leaseRes.outcome === "already_dispatched" ? true : settled.alreadyDispatched,
      dispatchedSummary: leaseRes.record?.summary ?? settled.dispatchedSummary,
    });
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
          try {
            await harness.commit((tx) => tryApplyExplicitWorkTransferFromTurnInTx(tx, cid, currentTurnEntries, api.now()), ctx);
          } catch (err) {
            void harness.abortTask(api.taskId, BG).catch(() => {});
            if (ctx.abortSignal && !ctx.abortSignal.aborted) {
              await new Promise<void>((res) => {
                const t = setTimeout(res, 250);
                t.unref?.();
                ctx.abortSignal!.addEventListener("abort", () => { clearTimeout(t); res(); }, { once: true });
              });
            }
            throw err;
          }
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
