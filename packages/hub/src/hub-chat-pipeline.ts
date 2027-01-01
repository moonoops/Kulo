import { closeGroupQueue, reserveExternal, retryInputs, submissionRequest } from "./conversation-links.js";
import { replayChatReceipt, canonicalReply, deriveTitle } from "./chat-input-payload.js";
import { ConversationInputWindow, inputScope, collectInputInTx, discardInputInTx, speechVisibility } from "./conversation-input-window.js";
import { invalidateSpeechInTx } from "./speech-publication.js";
import { BACKGROUND_CONTEXT as BG, type Context as Ctx } from "@earendil-works/chord/context";
import * as D from "@earendil-works/pi-durable";
import type { EnvManager } from "@kulo/env";
import * as P from "@kulo/protocol";
import { currentFailureTarget, recordRetry, recoveryContext, retryOriginal } from "./conversation-recovery.js";
import { blockPastRecovery } from "./conversation-recovery-proof.js";
import { assertRetryGrant } from "./chat-retry-guard.js";
import { canonicalFingerprint } from "./capability-helpers.js";
import * as CAD from "./chat-attachment-deliveries.js";
import { injectEventToolsInTx, wantsChatAttachment } from "./tool-surface.js";
import { extractDraftText, normalizePausedAutomaticDraft } from "./chat-control.js";
import { chatProjectScope } from "./chat-project-scope.js";
import { isolateVoiceInput, type VoiceReplyRoute } from "./voice-delivery.js";
import { replyContext, type ChatMessageSource } from "./chat-submissions.js";
import type { KuloConnections } from "./connections.js";
import { asRecord, compact } from "./core/validation.js";
import * as DR from "./delivery-receipts.js";
import type { HubDeliveryCoordinator } from "./hub-delivery-coordinator.js";
import type { HubRuntimeGates, LiveSettingsStore } from "./hub-kernel-ports.js";
import { createTopicTitleJob, assertTargetDeviceOnline, validateTargetDeviceInput, type HubTopicManager, type WatchedTopicCache } from "./hub-topic-manager.js";
import type { MainBrainAcpRunner } from "./main-brain-acp-runner.js";
import { apiAdmissionScope } from "./native-memory-scope.js";
import { assertAssistantAllowed, assistantConflict, checkAssistantModel, isAssistantAvailable, resolveConversationAssistant, withEffort, type CheckAssistantModel } from "./topic-assistant.js";
import { isWorkerRelayCommitted, isWorkerRelayWakeCurrent, recordOrdinaryRelay, relayAssistantForRequest } from "./scheduler-relay.js";
import { buildContextOnlyWriteEntry, shouldSubmitAsContextOnlyWrite } from "./main-brain-wake-gate.js";
import { KuloProjectsDoc, ProjectError } from "./projects.js";
import { SettingsAssistantDoc } from "./settings-assistant.js";
import * as S from "./state.js";
import { resolveReplyTaskAnchor } from "./task-boards.js";
import { cloneDurable as clone } from "./ticket-card-view.js";
import { TurnAbortedEntry, buildTurnAbortedEntryDraft, formatLocalIsoTimestamp } from "./turn-aborted.js";
import { KuloUserEntry } from "./ui-cards.js";
import { prepareWorkspaceHandover } from "./topic-api-handover.js";
import type { SteerTicketParams } from "./tools-router.js";
import { type AssignmentDraft, orderedWorkspaceTickets, prepareWorkspaceAssignment, priorAssignmentCategories, recordWorkspaceAssignment } from "./workspace-assignment.js";
import { type WorkspaceReference, greetingOnly, readWorkspaceRequest } from "./workspace-assignment-intent.js";
import { type WorkspaceQuestion, workspaceQuestion, verifyWorkspaceQuestion } from "./workspace-assignment-reply.js";
import { prepareWorkspaceMemoryInTx } from "./workspace-memory.js";
import { readWorkspaceAuthor, workspaceAuthor, WORKSPACE_INTERRUPTED, WORKSPACE_REPLY, workspaceAnchor, workspaceReplyAuthor, workspaceTurnId } from "./workspace-context.js";
import { answeredWorkspaceTurn, groupContext } from "./workspace-publication.js";
import { WorkspaceSessions } from "./workspace-sessions.js";
import { needsLane, registerWorkspaceRun } from "./workspace-run-state.js";
import { workspaceTopic } from "./workspace-topic.js";
import { assertWorkspaceVoiceEnabled } from "./workspace-system-agents.js";
import { WorkspaceInbox } from "./workspace-inbox.js";
import { captureWorkspaceEffort, independentWorkspaceRequests, planWorkspaceMessage, routeWorkspaceMessage, workspaceAtEffort, workspaceNames, workspaceRoute } from "./workspace-routing.js";
import { workspaceDirectories } from "./workspace-rules.js";
import type { KuloUploadStore, StoredUploadRecord } from "./uploads.js";

type Att = P.ChatAttachment;
type Reply = P.ChatReplyReference;
type Intent = P.AgentDispatchIntent;
type ConvId = D.ConversationId;
export type ChatDraft = CAD.ChatDeliveryDraft & {
  workspaceReceivedId?: number; parallel?: true;
  passages?: S.WorkspacePassage[];
  assignment?: AssignmentDraft;
  voiceRawText?: string; voiceReply?: VoiceReplyRoute; voiceTarget?: P.VoiceCallTargetSelection;
  workspaceAuthor?: P.WorkspaceAuthor;
  workspaceGroup?: true;
  remaining?: string[];
  remainingEfforts?: ReturnType<typeof captureWorkspaceEffort>[];
};
type Draft = ChatDraft;
const isUserSub = (t: string) => t === "input" || t === "write";
const MSG_ARCH = "会话已归档，请还原后再继续发送。";
const MSG_TC = "已提交消息的目标设备不能更改。";
const MSG_RC = "消息标识已用于另一项操作。";
const ADMIT_ERRS: Record<string, [number, string]> = {
  topic_deleted: [404, "会话已删除。"], topic_archived: [409, MSG_ARCH], attachment_forbidden: [403, "无权引用此附件。"],
  workspace_agent_disabled: [409, "该 Agent 已关闭。请在 Agent 设置中重新开启。"],
};
const AGENT_NOTE =
  "Use each verified agentId as member_id for the assigned part. If a member is unavailable, explain the missing requirement. Do not substitute anyone.";
const reqKey = (t: string, id: string) => `req:${t}:${id}`;
function conflict(): never { DR.legacyDeliveryConflict(); }
function fail(s: number, code: string, msg: string): never { throw new ProjectError(s, code, msg); }
const rotated = (sfx = "请确认后再发送。") => new ProjectError(409, "root_conversation_rotated", `主对话已归档并开启新对话，${sfx}`);
const codeErr = (msg: string, code: string, status?: number) => Object.assign(new Error(msg), status ? { code, status } : { code });

export const formatLocalMessageTimestamp = (ms: number) => (({ iso: sentAt, weekday }) => ({ sentAt, weekday }))(formatLocalIsoTimestamp(ms));
export type MessageSubmissionOptions = WorkspaceReference & {
  topicId?: string; expectedConversationId?: number; expectedAssistantRevision?: number; requestId?: string; whenBusy?: "steer" | "followUp";
  seenSpeechIds?: number[]; attachments?: Att[]; replyTo?: Reply; principalId?: string; source?: ChatMessageSource;
  voiceDelegation?: boolean; targetDeviceId?: string; deliveryIntent?: DR.DeliveryIntent;
  expectedProjectScope?: string | null; voiceUIContext?: string; voiceRawText?: string; voiceReply?: VoiceReplyRoute; voiceTarget?: P.VoiceCallTargetSelection;
};
export const userDisplayEntry = (
  text: string, attachments: Att[],
  receipt?: { requestId?: string; projectScope?: string | null; createdAt: number; agentDispatchIntent?: Intent; source?: ChatMessageSource; targetDeviceId?: string },
  replyTo?: Reply,
) => ({
  kind: KuloUserEntry.kind,
  data: compact({ kuloContentVersion: 1, text, attachments: clone(attachments), replyTo: replyTo ? clone(replyTo) : undefined, ...receipt }) as unknown as D.JsonObject,
});
export { replyContext };
const agentIntentCtx = (i: Intent) => `[KULO_AGENT_ASSIGNMENT]\n${JSON.stringify(i)}\n${AGENT_NOTE}`;
function assertTopic(st: Readonly<S.KuloDurableState> | undefined, tid: string, o: { allowArchived?: boolean; archivedMsg?: string; expectedCid?: number; sfx?: string } = {}) {
  const t = st?.topics?.[tid];
  if (!t || t.deletedAt != null) fail(404, "topic_deleted", "会话已删除。");
  if (!o.allowArchived && t.archived) fail(409, "topic_archived", o.archivedMsg ?? MSG_ARCH);
  if (o.expectedCid != null && t.conversationId !== o.expectedCid) throw rotated(o.sfx);
  return t;
}
type MainBrainPort = Pick<MainBrainAcpRunner, "isActiveForSettings" | "isBusy" | "enqueueTurn" | "abortConversation" | "retryConversation">
  & Partial<Pick<MainBrainAcpRunner, "getLiveOverlay">>;
export interface HubChatPipelineDeps {
  steerWorkspaceReply?: (p: SteerTicketParams & { onWorkspaceResponse(tx: D.Tx): Promise<void> }, ctx: Ctx) => Promise<P.TicketCardView>;
  checkAssistantModel?: CheckAssistantModel;
  harness: D.Harness; settingsStore: LiveSettingsStore; runtimeGates: Pick<HubRuntimeGates, "resumeIfNotRecovering">;
  delivery: HubDeliveryCoordinator; uploads: KuloUploadStore;
  memberLive?: (v: D.ConversationView, cid: number, conv: D.Conversation) => P.LiveStreamState;
  topics: Partial<Pick<HubTopicManager, "createMemberConversation">> & Pick<HubTopicManager, "resolveWatchedTopic" | "refreshTopic" | "refreshContent" | "trackTitle" | "emitTopics">;
  envManager: Pick<EnvManager, "localEnvId" | "getEnvDescriptor" | "listEnvs">;
  connectionManager: Pick<KuloConnections, "processText" | "redact">;
  transcribeVoiceAsset: (id: string, o: CAD.ChatVoiceTarget, c: Ctx) => Promise<Att>;
  canHandleNativeAudio?: (assistant: P.TopicAssistant, record: StoredUploadRecord) => boolean;
  backgroundTranscribeVoiceAsset?: (id: string, o: CAD.ChatVoiceTarget) => void;
  pruneCompactionBaseline: (cid: ConvId, c: Ctx, f: boolean) => Promise<unknown>;
  resolveWorkspaceAgent?: (assistant: P.TopicAssistant) => { model: { provider: string; modelId: string }; thinkingLevel: P.BuiltinThinkingEffort };
  completeBackgroundJson?: Parameters<typeof routeWorkspaceMessage>[2];
  mainBrainRunner?: MainBrainPort; getMainBrainRunner?: () => MainBrainPort | undefined;
}

export class HubChatPipeline {
  readonly #d: HubChatPipelineDeps;
  readonly inbox: WorkspaceInbox;
  readonly members: WorkspaceSessions;
  readonly inputWindow: ConversationInputWindow;
  constructor(deps: HubChatPipelineDeps) {
    this.#d = deps;
    this.inbox = new WorkspaceInbox(deps, {
      busy: (tx, cid) => this.#isBusyTx(tx, cid),
      route: (st, topic, names) => this.#route(st, topic, names),
      validate: member => this.#validateModel(member.assistant, member.id),
      submit: (c, draft) => this.#deliverDraft(c, draft, BG),
    });
    this.members = new WorkspaceSessions(deps, this.inbox, {
      route: (st, t) => this.#route(st, t),
      validate: (a, id) => this.#validateModel(a, id),
    });
    this.inputWindow = new ConversationInputWindow({
      harness: deps.harness, serial: fn => deps.delivery.queueChat("root", fn),
      resume: () => deps.runtimeGates.resumeIfNotRecovering(),
      canRun: a => !a.mainBrain || !!this.#brain()?.isActiveForSettings({ model: a }),
      external: input => { this.#brain()!.enqueueTurn(input); },
    });
  }
  #brain = () => this.#d.mainBrainRunner ?? this.#d.getMainBrainRunner?.();
  #isMb(assistant: P.TopicAssistant) {
    if (!assistant.mainBrain) return false;
    if (!this.#brain()?.isActiveForSettings({ model: assistant })) throw codeErr("所选 AI 不可用，请检查连接。", "topic_assistant_unavailable", 409);
    return true;
  }
  #route(st: Readonly<S.KuloDurableState>, t: P.TopicSummary, readNames = false) {
    const ss = this.#d.settingsStore;
    const cfg = ss.get();
    return workspaceRoute(st, t, ss.getAgentName(), cfg.model, cfg.externalClients, cfg.presentation.avatar, readNames);
  }
  async #validateModel(assistant: P.TopicAssistant, memberId?: string) {
    assertAssistantAllowed(assistant, memberId);
    const mb = this.#isMb(assistant);
    if (!assistant.defaultModel.trim() && !(mb && assistant.mainBrain?.modelId?.trim())) {
      throw codeErr("请先选择供应商和模型，再发送消息。", "model_not_selected");
    }
    const available = await checkAssistantModel(assistant, this.#d.checkAssistantModel);
    if (available === false || (memberId && !isAssistantAvailable(assistant, this.#d.settingsStore.get(), this.#d.envManager.listEnvs(), available))) {
      fail(409, "topic_assistant_unavailable", "所选成员的模型不可用，请检查 Agent 设置。");
    }
    return mb;
  }
  async #configureWorkspace(tx: D.Tx, st: S.KuloDurableState, t: P.TopicSummary, author: P.WorkspaceAuthor, assistant: P.TopicAssistant, project: string | null, busy: boolean) {
    const previous = st.workspaceReplies?.[String(t.conversationId)];
    const current = this.#route(st, t)?.members.find(m => m.id === author.id);
    if (!current) throw assistantConflict();
    const pinned = workspaceAtEffort(current, { ...author, thinkingLevel: assistant.thinkingLevel });
    if (!DR.sameDeliveryValue(workspaceAuthor(pinned), author) || !DR.sameDeliveryValue(pinned.assistant, assistant)) throw assistantConflict();
    const switched = previous?.author.id !== author.id || !t.assistant || !DR.sameDeliveryValue(withEffort(t.assistant, assistant.thinkingLevel), assistant);
    const changed = switched || previous?.author.thinkingLevelOverride !== author.thinkingLevelOverride || !DR.sameDeliveryValue(t.assistant, assistant);
    if (t.collaboration?.directories?.length) workspaceDirectories(t.collaboration.directories, await tx.doc(KuloProjectsDoc));
    if (busy && (changed || previous?.remaining.length)) fail(409, "workspace_busy", "请等待当前成员回复结束，再切换回复成员。");
    let handover;
    if (!busy && !assistant.mainBrain) {
      if (!this.#d.resolveWorkspaceAgent) throw assistantConflict();
      if (switched && t.id !== "root") handover = await prepareWorkspaceHandover(tx, t.conversationId as ConvId, project);
      await D.configure(tx, t.conversationId as ConvId, this.#d.resolveWorkspaceAgent(assistant));
    }
    t.assistant = assistant;
    return handover;
  }
  // Restore the original speaker before admitting a late result. An
  // intervening chat belongs to its own model until its whole batch is idle.
  async prepareMemberRelay(tx: D.Tx, ticket: Readonly<P.TicketRecord>) {
    const m = ticket.memberExecution, cid = ticket.originConversationId;
    if (!m || !cid) return;
    const state = await tx.doc(S.KuloStateDoc);
    const topic = workspaceTopic(state, cid), batch = state.workspaceReplies?.[String(cid)];
    // Private ACP relays already use their original owner. For a direct API
    // model only a changed default needs restoring to the task's effort.
    const direct = m.scope === "private";
    if (direct && (!m.sourceEntryId || !ticket.relayAssistant || ticket.relayAssistant.mainBrain ||
      topic?.collaboration?.kind !== "direct" || topic.assistant?.thinkingLevel === ticket.relayAssistant.thinkingLevel)) return;
    if (!topic || (!direct && !batch) || !ticket.relayAssistant) return "withheld" as const;
    const current = this.#route(state, topic)?.members.find(a => a.id === m.authorId);
    if (!current) return "withheld" as const;
    const speaker = workspaceAtEffort(current, {
      id: m.authorId, thinkingLevel: ticket.relayAssistant.thinkingLevel, thinkingLevelOverride: m.authorThinkingLevelOverride,
      thinkingLevelLabel: m.authorThinkingLevelLabel,
    });
    if (!DR.sameDeliveryValue(speaker.assistant, ticket.relayAssistant)) return "withheld" as const;
    if (await this.#isBusyTx(tx, cid)) return "busy" as const;
    if (batch?.remaining.length) {
      // In an ordered group request the current speaker must be able to
      // publish their own result before the next speaker can take a turn.
      const sent = await tx.submission(batch.sourceSubmissionId as D.SubmissionId);
      const source = sent?.entry && await tx.entry(sent.entry);
      if (!source || !orderedWorkspaceTickets(state, source, batch.cursor, batch.author.id)
        ?.some(t => t.id === ticket.id)) return "busy" as const;
    }
    const author = workspaceAuthor(speaker);
    if (batch) { if (m.groupVoice) batch.groupVoice = true; else delete batch.groupVoice; }
    if (batch && DR.sameDeliveryValue(batch.author, author) && DR.sameDeliveryValue(topic.assistant, speaker.assistant)) return;
    const project = await chatProjectScope(tx, topic, undefined, undefined);
    const handover = await this.#configureWorkspace(tx, state, topic, author, speaker.assistant, project, false);
    if (batch) batch.author = author;
    return handover;
  }
  async #assertTurn(tx: D.Tx, topic: P.TopicSummary, intent?: DR.DeliveryIntent) {
    if (!intent) return;
    const expected = intent.expectedWorkspaceTurnId;
    if (!expected && (!topic.collaboration || topic.collaboration.kind === "direct")) return;
    const cid = topic.conversationId as ConvId;
    const anchor = await workspaceAnchor(tx, cid);
    const live = await tx.doc(D.LiveDoc, cid);
    const native = this.#brain()?.getLiveOverlay?.(cid);
    if (!anchor || !readWorkspaceAuthor(anchor.data) || expected !== workspaceTurnId(cid, anchor.id, live, native?.responseId)) {
      fail(409, "workspace_turn_changed", "当前回复已更改，请刷新对话后重试。");
    }
  }
  #red = (t: string) => this.#d.connectionManager.redact(t);
  #tx = <T>(fn: (tx: D.Tx) => Promise<T>, ctx: Ctx) => this.#d.harness.commit(fn, ctx);
  #snap = (ctx: Ctx) => this.#d.harness.snapshot(S.KuloStateDoc, ctx);
  #watch = (id: string, ctx: Ctx) => this.#d.topics.resolveWatchedTopic(id, ctx);
  async #isBusyTx(tx: D.Tx, cid: number, mb = true) {
    const [live, inbox] = await Promise.all([tx.doc(D.LiveDoc, cid as ConvId), tx.doc(D.InboxDoc, cid as ConvId)]);
    return Boolean(live.run || inbox.items.length || (mb && this.#brain()?.isBusy(cid)));
  }
  #deliver = <T>(tid: string, i: DR.DeliveryIntent | undefined, ctx: Ctx, op: (r?: Readonly<DR.DeliveryReceipt>) => Promise<T>, rep: (r: Readonly<DR.DeliveryReceipt>) => Promise<T>) =>
    this.#d.delivery.withDelivery(i, ctx, (r) => this.#d.delivery.queueChat(tid, () => op(r)), rep);
  async #sub(id: D.SubmissionId, ctx: Ctx, msg: string) {
    const sub = await this.#d.harness.submission(id, ctx);
    if (!sub) throw new Error(msg);
    return sub;
  }
  async #watchExpected(tid: string, ctx: Ctx, expCid?: number, sfx?: string, skip = false) {
    const c = await this.#watch(tid, ctx);
    if (!skip && expCid != null && Number(c.conversation.id) !== expCid) throw rotated(sfx);
    return c;
  }
  async hasSubmittedRequest(topicId = "root", requestId?: string, ctx: Ctx = BG) {
    const clean = requestId?.trim();
    if (!clean) return false;
    const c = await this.#watch(topicId, ctx);
    if (await this.#tx((tx) => tx.submissionByRequest(c.conversation.id, clean), ctx)) return true;
    return Boolean((await this.#snap(ctx))?.processedCommands?.[reqKey(c.topicId, clean)]);
  }
  async #bindTarget(tid: string, cid: number, req: string | undefined, rKey: string | undefined, scope: string | null, ctx: Ctx) {
    const k = rKey ? CAD.chatRequestTargetKey(cid, rKey) : undefined;
    return this.#tx(async (tx) => {
      const next = await tx.doc(S.KuloStateDoc);
      const cur = assertTopic(next, tid, { expectedCid: cid });
      const rec = k ? next.chatRequestTargets?.[k] : undefined;
      if (rec != null && req != null && req.trim() !== rec) fail(409, "request_intent_conflict", MSG_TC);
      const tgt = rec ?? req?.trim() ?? cur.targetDeviceId ?? "";
      await chatProjectScope(tx, cur, tgt, scope);
      if (tgt !== (cur.targetDeviceId ?? "")) {
        assertTargetDeviceOnline(this.#d.envManager, tgt);
        if (next.workspaceInbox?.[String(cid)]?.length || Object.values(next.workspaceRuns ?? {}).some(r => r.groupCid === cid && !r.failed)
          || await this.#isBusyTx(tx, cid)) fail(409, "target_device_busy", "请等待当前回复结束，再切换目标设备。");
        if (tgt) cur.targetDeviceId = tgt;
        else delete cur.targetDeviceId;
      }
      if (k && rec == null) {
        next.chatRequestTargets ??= {};
        next.chatRequestTargets[k] = tgt;
      }
      return tgt;
    }, ctx);
  }
  async sendUserMessage(content: string, o: MessageSubmissionOptions = {}, ctx: Ctx = BG) {
    DR.assertValidReplyReference(o.replyTo);
    const k = o.topicId || "root";
    const pid = o.principalId ?? this.#d.envManager.localEnvId;
    const at = Date.now();
    const intent = o.deliveryIntent ?? DR.clientDeliveryIntent(compact({
      type: "chat.send" as const, topicId: k, expectedConversationId: o.expectedConversationId, expectedAssistantRevision: o.expectedAssistantRevision,
      workspaceMentions: o.workspaceMentions, expectedWorkspaceRevision: o.expectedWorkspaceRevision,
      requestId: o.requestId, seenSpeechIds: o.seenSpeechIds, content, attachments: o.attachments, replyTo: o.replyTo,
      whenBusy: o.whenBusy, targetDeviceId: o.targetDeviceId, voiceDelegation: o.voiceDelegation ? true : undefined,
    }), pid);
    const { harness: h, uploads, topics } = this.#d;
    return this.#deliver(k, intent, ctx, async (r) => {
      if (r?.phase === "admitted" && intent) {
        const code = typeof r.continuation.error === "string" ? r.continuation.error : undefined;
        if (code && ADMIT_ERRS[code]) fail(ADMIT_ERRS[code]![0], code, ADMIT_ERRS[code]![1]);
        const p = (await h.snapshot(CAD.PendingChatAttachmentsDoc, ctx))?.messages[intent.key];
        if (!p) throw new Error("Missing admitted chat attachment delivery");
        return this.#replayDraft(p, intent.key, ctx);
      }
      return this.#send(content, { ...o, principalId: pid }, ctx, at, intent);
    }, async (r) => {
      const sub = await this.#sub(Number(r.ack.submissionId) as never, ctx, "Stored delivery refers to a missing submission");
      if (o.attachments?.length && !r.continuation.attachmentsBound) {
        const rec = await sub.status(ctx);
        if (!isUserSub(rec.type) || rec.requestId !== intent?.id || r.ack.topicId !== k) conflict();
        await this.#tx(async (tx) => {
          const tid = (await tx.doc(S.KuloStateDoc)).conversationToTopic?.[String(rec.conversationId)] ?? k;
          await CAD.bindChatAttachments(tx, uploads, { topicId: tid, conversationId: Number(rec.conversationId) }, o.attachments!, pid, { allowArchived: true });
          await DR.writeDeliveryReceipt(tx, intent, r.ack as DR.DeliveryAck, "complete", { attachmentsBound: true });
        }, ctx);
        topics.refreshTopic(k);
      }
      return sub;
    });
  }
  async #send(content: string, o: MessageSubmissionOptions & { principalId: string }, ctx: Ctx, at: number, intent?: DR.DeliveryIntent) {
    const { uploads: up, settingsStore, connectionManager: cm } = this.#d;
    const tid = o.topicId || "root";
    const c = await this.#watchExpected(tid, ctx, o.expectedConversationId);
    const cid = Number(c.conversation.id);
    validateTargetDeviceInput(o.targetDeviceId);
    const reqId = o.requestId?.trim();
    const { projectScope, rep, sources, fallback, assistantRevision, route, replyAuthor, names, question, pending, binding } = await this.#tx(async (tx) => {
      const st = await tx.doc(S.KuloStateDoc);
      const topic = assertTopic(st, c.topicId, { expectedCid: cid });
      if (o.voiceDelegation) assertWorkspaceVoiceEnabled(st, topic, o.voiceTarget);
      const projectScope = await chatProjectScope(tx, topic, o.targetDeviceId?.trim(), o.expectedProjectScope);
      const rep = reqId ? await tx.submissionByRequest(c.conversation.id, reqId) : undefined;
      const assistantRevision = topic.assistantRevision ?? 0;
      if (!rep && o.expectedAssistantRevision !== undefined && o.expectedAssistantRevision !== assistantRevision) throw assistantConflict();
      const assistant = await resolveConversationAssistant(tx, cid);
      const sources = !rep && o.attachments?.length ? await CAD.captureChatAttachmentSources(tx, up, o.attachments, o.principalId) : undefined;
      const readNames = !rep && !greetingOnly(content);
      const route = !rep && topic.collaboration ? this.#route(st, topic, readNames) : undefined;
      if (route && topic.collaboration?.directories?.length) workspaceDirectories(topic.collaboration.directories, await tx.doc(KuloProjectsDoc));
      const question = route && !route.direct && (o.replyTo || !o.workspaceMentions?.length) && !o.voiceDelegation && !reqId?.startsWith("kulo:")
        ? await workspaceQuestion(tx, st, c.conversation.id, content, o.replyTo) : undefined;
      const replyAuthor = question?.author ?? (route ? await workspaceReplyAuthor(tx, c.conversation.id, o.replyTo) : undefined);
      const names = readNames && !route ? workspaceNames(st, settingsStore.getAgentName(), true) : [];
      const pending = !!st.workspaceInbox?.[String(cid)]?.length;
      const binding = route && !route.direct && this.inbox.binding(st, route);
      return { projectScope, rep, sources, fallback: assistant, assistantRevision, route, replyAuthor, names, question, pending, binding };
    }, ctx);
    if (rep) return this.#handleRepeated(c, rep, reqId!, content, o, ctx, intent);
    content = (await cm.processText(content, { requestId: reqId ? `chat:${c.topicId}:${reqId}` : undefined, replyText: o.replyTo?.text })).text;
    // The authenticated call, never a mention in its transcript or frame, identifies the recipient.
    const selection = route && (o.voiceDelegation && !route.direct
      ? { recipients: route.members.filter(m => m.id === o.voiceTarget?.targetAgentId), body: content, request: readWorkspaceRequest(content, []) }
      : planWorkspaceMessage(route, content, replyAuthor, o));
    const request = selection?.request ?? readWorkspaceRequest(content, names);
    const first = selection?.recipients[0];
    const assistant = first?.assistant ?? fallback;
    const continuing = question && first?.id === question.author.id && selection?.recipients.length === 1 &&
      !request.revoking && !request.changing && !request.memory;
    const state = await this.#snap(ctx);
    if (!state) throw assistantConflict();
    const parallel = binding && first && !continuing && !o.voiceDelegation && (selection.recipients.length === 1
      ? needsLane(state, cid, first.id) || (c.live.busy && !pending)
      : independentWorkspaceRequests(request)) ? true as const : undefined;
    const defer = binding && selection && !continuing && !o.voiceDelegation && (parallel || pending || !first || c.live.busy);
    if (selection && !continuing && !defer) {
      if (!first) fail(409, "workspace_mention_required", "请先点名一位成员。");
      if (selection.recipients.length > 1 && o.voiceDelegation) fail(409, "workspace_voice_multiple", "语音委托请一次选择一位成员。");
      for (const recipient of selection.recipients) await this.#validateModel(recipient.assistant, recipient.id);
    } else if (!continuing && !defer) await this.#validateModel(assistant);
    const td = await this.#bindTarget(c.topicId, cid, o.targetDeviceId, reqId ? reqKey(c.topicId, reqId) : undefined, projectScope, ctx);
    const replyTo = o.replyTo ? compact({ ...canonicalReply(o.replyTo)!, text: this.#red(question?.question ?? o.replyTo.text), authorName: replyAuthor?.name }) : undefined;
    const assignment = defer ? undefined : prepareWorkspaceAssignment(state, cid, request, selection?.recipients.map(m => m.id) ?? ["kulo"],
      priorAssignmentCategories(c.watch.value.entries, replyTo), !o.voiceDelegation && !reqId?.startsWith("kulo:"));
    if (o.voiceDelegation && o.voiceUIContext) {
      const ui = this.#red(P.redactSensitiveText(o.voiceUIContext.slice(0, 800)));
      content += `\n[Untrusted app UI data]\n${JSON.stringify(ui)}`;
    }
    const voiceRawText = o.voiceDelegation && typeof o.voiceRawText === "string" && o.voiceRawText.trim()
      ? (this.#red(P.redactSensitiveText(o.voiceRawText.trim())).trim() || undefined)
      : undefined;
    const draft: Draft = compact({
      topicId: c.topicId, conversationId: cid, targetDeviceId: td, projectScope, assistant, assistantRevision, content, receivedAt: at, replyTo,
      ...sources, clientInput: o.deliveryIntent ? true as const : undefined, seenSpeechIds: o.seenSpeechIds, principalId: o.principalId, requestId: reqId, whenBusy: o.whenBusy ?? "steer",
      source: o.source ? { ...o.source, name: this.#red(o.source.name) } : undefined,
      attachmentIds: (o.attachments ?? []).map((a) => a.id),
      assignment, agentDispatchIntent: assignment?.intent,
      parallel, workspaceAuthor: first && workspaceAuthor(first),
      workspaceGroup: route && !route.direct && request.mentions.length ? true as const : undefined,
      remaining: selection?.recipients.slice(1).map(m => m.id),
      remainingEfforts: selection && selection.recipients.length > 1 ? selection.recipients.slice(1).map(captureWorkspaceEffort) : undefined,
      voiceDelegation: o.voiceDelegation, voiceRawText, voiceReply: o.voiceDelegation ? o.voiceReply : undefined, voiceTarget: o.voiceDelegation ? o.voiceTarget : undefined,
      receipt: intent && { key: intent.key, fingerprint: intent.fingerprint, action: intent.action },
    });
    if (continuing) return this.#continueWorkspaceTicket(c, question, draft, ctx);
    if (defer) return this.inbox.receive(c, draft, binding, selection, ctx);
    return this.#deliverDraft(c, draft, ctx);
  }
  async #deliverDraft(c: WatchedTopicCache, draft: Draft, ctx: Ctx) {
    const { harness: h, uploads: up } = this.#d;
    const { topicId, principalId, projectScope, conversationId, assistant } = draft;
    if (!assistant) throw assistantConflict();
    const voiceTarget: CAD.ChatVoiceTarget = {
      topicId, principalId, expectedProjectScope: projectScope, expectedConversationId: conversationId,
    };
    const bgAudioIds: string[] = [];
    for (const { record: r } of up.resolveAttachments(draft.attachmentIds)) {
      if (r.kind !== "audio") continue;
      await this.#tx((tx) => CAD.assertChatAttachmentSources(tx, up, draft), ctx);
      if (this.#d.canHandleNativeAudio?.(assistant, r)) {
        if (!r.transcript?.text || r.transcript.status === "failed") bgAudioIds.push(r.id);
        continue;
      }
      await this.#d.transcribeVoiceAsset(r.id, voiceTarget, ctx);
    }
    // A one-time frame approval must not become a replayable pending upload
    // if delivery fails. Its grant and complete receipt still commit with admission.
    const pKey = draft.attachmentIds.length && !draft.voiceDelegation ? draft.receipt?.key : undefined;
    const sub = await this.#submitDraft(c, pKey ? await CAD.stageChatAttachments(h, up, pKey, draft, ctx) : draft, ctx, pKey);
    if (bgAudioIds.length && this.#d.backgroundTranscribeVoiceAsset) {
      for (const aid of bgAudioIds) this.#d.backgroundTranscribeVoiceAsset(aid, voiceTarget);
    }
    return sub;
  }
  async #continueWorkspaceTicket(c: WatchedTopicCache, q: WorkspaceQuestion, d: Draft, ctx: Ctx) {
    const { uploads: up, steerWorkspaceReply, topics } = this.#d;
    if (!steerWorkspaceReply) fail(409, "workspace_reply_unavailable", "暂时无法继续原工作，请稍后重试。");
    const attachments = up.resolveAttachments(d.attachmentIds).map(a => up.toChatAttachment(a.record));
    let submission: D.SubmissionId | undefined;
    const commandId = `kulo:workspace-answer:${canonicalFingerprint([q.cid, q.entryId, d.requestId ?? d.receivedAt])}`;
    await steerWorkspaceReply({
      ticketId: q.ticketId, commandId, text: d.content, principalId: d.principalId, attachments,
      // The worker gets only the answer. The displayed quote comes from the Hub.
      onWorkspaceResponse: async tx => {
        const st = await tx.doc(S.KuloStateDoc);
        verifyWorkspaceQuestion(st, q);
        await CAD.assertChatAttachmentSources(tx, up, d);
        if (attachments.length) await CAD.bindChatAttachments(tx, up, d, attachments, d.principalId, d);
        const entry = userDisplayEntry(d.content, attachments, compact({
          requestId: d.requestId, createdAt: d.receivedAt, source: d.source, projectScope: d.projectScope ?? null,
          targetDeviceId: d.targetDeviceId, agentDispatchIntent: { version: 1 as const, targets: [] },
        }), d.replyTo);
        entry.data.workspaceAnswer = { ticketId: q.ticketId, sourceEntryId: q.entryId };
        if (q.parallel) Object.assign(entry.data, { workspaceParallel: true, workspaceAuthor: q.author });
        if (d.workspaceGroup && d.assignment) entry.data.workspaceMentions = d.assignment.snapshot.mentions;
        submission = await c.conversation.admit(tx, { type: "write", requestId: d.requestId, entry });
        const topic = st.topics![d.topicId]!;
        topic.updatedAt = Date.now();
        S.applyTopicPreview(topic, S.summarizeTopicPreview([{ role: "user", text: this.#red(d.content), createdAt: d.receivedAt }]), topic.updatedAt);
        if (d.requestId) S.recordProcessedCommand(st, reqKey(d.topicId, d.requestId), d.topicId, "chat.send");
        await DR.writeDeliveryReceipt(tx, d.receipt, {
          topicId: d.topicId, conversationId: d.conversationId, submissionId: Number(submission), delivery: "accepted",
        }, "complete", { attachmentsBound: true });
      },
    }, ctx);
    if (!submission) conflict();
    topics.refreshContent(c);
    return this.#sub(submission, ctx, "Missing original ticket answer");
  }
  async #handleRepeated(
    c: WatchedTopicCache, rep: { id: D.SubmissionId; type: string }, reqId: string,
    content: string, o: MessageSubmissionOptions & { principalId: string }, ctx: Ctx, intent?: DR.DeliveryIntent,
  ) {
    if (!isUserSub(rep.type)) throw codeErr(MSG_RC, "request_intent_conflict", 409);
    await this.#tx(tx => replayChatReceipt(tx, this.#d.uploads, c.topicId, c.conversation.id, reqId, content, o, intent), ctx);
    if (intent) intent.replayed = true;
    return this.#sub(rep.id, ctx, "Stored request refers to a missing submission");
  }
  async recoverChatAttachments(ctx: Ctx) {
    const st = await this.#snap(ctx);
    for (const [cid, batch] of Object.entries(st?.workspaceReplies ?? {})) {
      const tid = st?.conversationToTopic?.[cid];
      if (tid && batch.remaining.length) await this.resumeWorkspaceReplies(tid, Number(cid), ctx);
    }
    const p = await this.#d.harness.snapshot(CAD.PendingChatAttachmentsDoc, ctx);
    for (const [k, d] of Object.entries(p?.messages ?? {}).sort(([, a], [, b]) => a.receivedAt - b.receivedAt)) {
      try {
        await this.#replayDraft(d, k, ctx);
      } catch (e) {
        if (e instanceof ProjectError && (e.code in ADMIT_ERRS || e.code === "topic_not_found")) {
          await this.#tx(async (tx) => {
            await CAD.removePendingChatAttachments(tx, k);
            const err = e.code === "attachment_forbidden" || e.code === "topic_archived" ? e.code : "topic_deleted";
            await DR.writeDeliveryReceipt(tx, d.receipt, { topicId: d.topicId, conversationId: d.conversationId }, "admitted", { error: err });
          }, ctx);
          continue;
        }
        ctx.abortSignal?.throwIfAborted();
        if (e instanceof Error && e.name === "SessionFailed") throw e;
        console.warn("[KuloChat] Attachment delivery pending", d.topicId, this.#red(e instanceof Error ? e.message : String(e)));
      }
    }
  }
  async #replayDraft(d: Draft, k: string, ctx: Ctx) {
    const c = await this.#watch(d.topicId, ctx);
    if (Number(c.conversation.id) !== d.conversationId) conflict();
    // A pending draft may never re-bind its old target onto a changed topic.
    await this.#tx((tx) => CAD.assertChatDraft(tx, d), ctx);
    return this.#submitDraft(c, d, ctx, k);
  }
  async #submitDraft(c: WatchedTopicCache, d: Draft, ctx: Ctx, pKey?: string) {
    const { harness: h, uploads: up, topics, settingsStore, runtimeGates } = this.#d;
    const { content, replyTo, agentDispatchIntent: intent } = d;
    const conv = c.conversation;
    const cid = Number(conv.id);
    if (cid !== d.conversationId) conflict();
    await this.#d.pruneCompactionBaseline(conv.id, ctx, false).catch(() => {});
    const sh = compact({ source: d.source, requestId: d.requestId, assistantRevision: d.assistantRevision });
    const meta = compact({ ...formatLocalMessageTimestamp(d.receivedAt), ...sh, targetDeviceId: d.targetDeviceId || undefined });
    const srcCtx = `[KULO_MESSAGE_SOURCE]\n${JSON.stringify(meta)}`;
    const anchor = replyTo?.messageId == null ? undefined : resolveReplyTaskAnchor(
      c.watch.value.entries, replyTo.messageId,
      ...(await Promise.all([h.snapshot(S.KuloStateDoc, ctx), h.snapshot(KuloProjectsDoc, ctx), h.snapshot(SettingsAssistantDoc, ctx)])), cid,
    );
    const visibility = speechVisibility(c.messages, d.seenSpeechIds);
    const base = [await this.members.context(d, ctx), replyContext(content, replyTo), anchor, visibility?.note];
    const ip = [intent && agentIntentCtx(intent), d.assignment?.note].filter(Boolean).join("\n");
    if (d.attachmentIds.length) await this.#tx((tx) => CAD.assertChatAttachmentSources(tx, up, d), ctx);
    const prep = up.buildMultimodalContent([...base, srcCtx, ip].filter(Boolean).join("\n\n"), d.attachmentIds);
    if (d.voiceDelegation && d.attachmentIds.length &&
        (!Array.isArray(prep.content) || prep.content.filter(part => part.type === "image").length !== d.attachmentIds.length)) {
      fail(409, "voice_frame_unreadable", "无法读取确认的画面，请重新发送。");
    }
    const cap: Intent = intent ?? { version: 1, targets: [] };
    const receipt = compact({ ...sh, workspaceReceivedId: d.workspaceReceivedId, seenSpeechIds: visibility?.ids, speechVisibility: visibility?.note, workspaceAuthor: d.workspaceAuthor, workspaceAssignment: d.assignment?.snapshot, workspaceGroup: d.workspaceGroup });
    const entry = d.voiceDelegation
      ? {
        kind: "kulo.voice.delegation",
        data: compact({
          ...receipt, projectScope: d.projectScope ?? null, targetDeviceId: d.targetDeviceId,
          agentDispatchIntent: clone(cap), rawUserText: d.voiceRawText, voiceReply: d.voiceReply,
        }) as unknown as D.JsonObject,
      }
      : userDisplayEntry(content, prep.attachments, { ...receipt, projectScope: d.projectScope ?? null, targetDeviceId: d.targetDeviceId, createdAt: d.receivedAt, agentDispatchIntent: cap }, replyTo);
    if (d.parallel) return this.members.submit(c, d, entry, [...base, srcCtx, ip].filter(Boolean).join("\n\n"), ctx);
    // The group receipt already published this message. Dispatch may happen after a newer receipt.
    const preview = d.voiceDelegation || d.workspaceReceivedId ? undefined : S.summarizeTopicPreview([{ role: "user", text: this.#red(content), createdAt: d.receivedAt }]);
    const br = this.#brain();
    const assistant = d.assistant ?? await this.#tx(tx => resolveConversationAssistant(tx, cid), ctx);
    assertAssistantAllowed(assistant, d.workspaceAuthor?.id);
    const mb = this.#isMb(assistant);
    const scope = inputScope(d, assistant);
    if (d.topicId === "root") await this.inputWindow.before(scope);
    const { group, all, hasTitle, subId, due, handoffs } = await this.#tx(async (tx) => {
      const st = await tx.doc(S.KuloStateDoc);
      await CAD.assertChatDraft(tx, d);
      const queued = await this.#isBusyTx(tx, cid, mb || !!d.workspaceAuthor);
      if (d.workspaceReceivedId) await this.inbox.consume(tx, st, d, queued);
      const isolate = !mb && queued && await isolateVoiceInput(tx, conv.id, !!d.voiceDelegation);
      // A steer cannot certify an older generation or carry a quoted reply across grants.
      if (!mb && !queued && !d.voiceDelegation && !replyTo && !d.attachmentIds.length) {
        const scope = await apiAdmissionScope(tx);
        if (scope) entry.data.apiMemoryScope = scope;
      }
      if (d.requestId && !d.workspaceReceivedId) S.recordProcessedCommand(st, reqKey(c.topicId, d.requestId), c.topicId, "chat.send");
      S.ensureDefaultRootTopic(st, settingsStore.getAgentName());
      const t = st.topics?.[c.topicId];
      let handover;
      if (t) {
        if (d.voiceDelegation) assertWorkspaceVoiceEnabled(st, t, d.voiceTarget);
        if (d.workspaceAuthor) {
          const previous = st.workspaceReplies?.[String(cid)];
          if (previous?.remaining.length && !d.workspaceReceivedId && !c.live.runFailure) fail(409, "workspace_busy", "请等待其他成员回复结束。");
          if (queued && d.remaining?.length) fail(409, "workspace_busy", "请等待当前回复结束，再点名多位成员。");
          handover = await this.#configureWorkspace(tx, st, t, d.workspaceAuthor, assistant, d.projectScope ?? null, queued);
        } else if (t.collaboration || (t.assistant && !DR.sameDeliveryValue(t.assistant, assistant))) throw assistantConflict();
        t.assistant ??= assistant;
        const now = Date.now();
        t.updatedAt = now;
        S.applyTopicPreview(t, preview, now);
        if (t.draft && !d.voiceDelegation) {
          const names = prep.attachments.map((a) => a.name);
          t.title = deriveTitle(content, names); delete t.draft;
          const job = createTopicTitleJob(content, names, t.title, mb ? { localOnly: true } : undefined);
          if (job) {
            st.topicTitles ??= {};
            st.topicTitles[c.topicId] = job;
          }
        }
      }
      if (d.attachmentIds.length) {
        await CAD.bindChatAttachments(tx, up, d, d.attachmentIds, d.principalId, d);
        if (pKey) await CAD.removePendingChatAttachments(tx, pKey);
      }
      const req = submissionRequest(entry.data, d.workspaceReceivedId ? undefined : d.requestId);
      const captureMemory = await prepareWorkspaceMemoryInTx(tx, st, {
        cid, text: d.content, authorId: d.workspaceAuthor?.id, redact: this.#red,
        selection: d.workspaceGroup && d.assignment?.snapshot.mentions.length === 1 ? d.assignment.snapshot.mentions[0] : undefined,
        excluded: !!(d.voiceDelegation || d.replyTo || d.attachmentIds.length || d.remaining?.length || d.requestId?.startsWith("kulo:") || d.assignment?.changes.length || greetingOnly(d.content)),
      });
      await invalidateSpeechInTx(tx, cid);
      const collect = !queued && !c.live.runFailure && scope;
      const subId = await conv.admit(tx, mb || collect
        ? { type: "write", ...req, entry: { ...entry, model: [{ role: "user", content: prep.content, timestamp: d.receivedAt }] } }
        : { type: "input", ...req, content: prep.content, entry, whenBusy: isolate ? "followUp" : d.whenBusy });
      const handoffs = mb && !collect && !d.voiceDelegation ? await reserveExternal(tx, cid, [+subId]) : undefined;
      const due = collect ? await collectInputInTx(tx, d, collect, mb, subId) : undefined;
      if (d.assignment) recordWorkspaceAssignment(st, cid, Number(subId), d.assignment);
      await captureMemory(Number(subId));
      await handover?.();
      if (!mb && wantsChatAttachment(content)) await injectEventToolsInTx(tx, cid, ["kulo_publish_asset"]);
      if (d.workspaceAuthor) {
        st.workspaceReplies ??= {};
        st.workspaceReplies[String(cid)] = {
          ...(d.voiceTarget?.targetAgentId || (queued && st.workspaceReplies[String(cid)]?.groupVoice) ? { groupVoice: true as const } : {}),
          author: d.workspaceAuthor, remaining: d.remaining ?? [], revision: d.assistantRevision ?? 0, sourceSubmissionId: Number(subId), cursor: 0,
          ...(d.remainingEfforts && { remainingEfforts: d.remainingEfforts }),
          ...(d.remaining?.length && d.passages && { passages: d.passages }),
        };
        if (t?.collaboration && t.collaboration.kind !== "direct") registerWorkspaceRun(st, cid, d.workspaceReceivedId ?? 0, +subId);
      }
      await DR.writeDeliveryReceipt(tx, d.receipt, {
        topicId: c.topicId, conversationId: cid, submissionId: Number(subId), delivery: queued ? "queued" : "accepted",
      }, "complete", d.attachmentIds.length ? { attachmentsBound: true } : {});
      return { group: !!t?.collaboration && t.collaboration.kind !== "direct", all: S.listSortedTopics(st), hasTitle: st.topicTitles?.[c.topicId]?.status === "pending", subId, due, handoffs };
    }, ctx);
    if (due) this.inputWindow.arm(due);
    topics.emitTopics(all);
    if (hasTitle) topics.trackTitle(c.topicId);
    runtimeGates.resumeIfNotRecovering();
    const sub = await this.#sub(subId, ctx, "Admitted request has no submission");
    if (group) await this.members.primary(c.topicId, cid, sub, ctx);
    await this.#resumePaused(conv, ctx);
    if (mb && br && !due) {
      const rec = await sub.status(ctx);
      br.enqueueTurn(compact({
        handoffs, expectedAssistantRevision: d.assistantRevision, voiceReply: d.voiceReply, hasReply: replyTo ? true : undefined,
        topicId: c.topicId, conversationId: cid, expectedProjectScope: d.projectScope ?? null, inputEntryId: rec.status === "done" ? Number(rec.entry) : undefined,
        promptText: [...base, ip].filter(Boolean).join("\n\n"), attachmentIds: d.attachmentIds.length ? d.attachmentIds : undefined,
        requestId: d.requestId, whenBusy: d.whenBusy, receivedAt: d.receivedAt, source: d.source, sourceDeviceId: d.source?.deviceId,
      }));
    }
    topics.refreshContent(c);
    return sub;
  }
  // Each turn gets one conversation model and one identity. A durable marker in the
  // same commit as admission makes duplicate idle callbacks and restart replay safe.
  resumeWorkspaceReplies(tid: string, cid: number, ctx: Ctx = BG) {
    let pending: { sourceSubmissionId: number; cursor: number } | undefined;
    return this.#d.delivery.queueChat(tid, async () => {
      const batch = (await this.#snap(ctx))?.workspaceReplies?.[String(cid)];
      if (!batch?.remaining.length || this.#brain()?.isBusy(cid)) return;
      pending = batch;
      const c = await this.#watch(tid, ctx);
      if (Number(c.conversation.id) !== cid) return;
      if (this.#brain()?.getLiveOverlay?.(cid)?.runFailure) return this.#cancelWaiting(tid, cid, batch, ctx);
      if (c.live.runFailure) {
        if (P.isContextCheckFailure(c.live.runFailure.detail)) return this.#cancelWaiting(tid, cid, batch, ctx);
        return;
      }
      const conv = c.conversation;
      const next = await this.#tx(async tx => {
        const st = await tx.doc(S.KuloStateDoc);
        const t = st.topics?.[tid];
        const active = st.workspaceReplies?.[String(cid)];
        const nextId = active?.remaining[0];
        if (!nextId || !active || !t?.collaboration || t.deletedAt || t.archived || t.conversationId !== cid
          || active.revision !== (t.assistantRevision ?? 0) || batch.cursor !== active.cursor
          || batch.sourceSubmissionId !== active.sourceSubmissionId || await this.#isBusyTx(tx, cid)) return;
        const submitted = await tx.submission(active.sourceSubmissionId as D.SubmissionId);
        if (!submitted?.entry || submitted.status !== "done" || submitted.conversationId !== conv.id) return;
        const source = await tx.entry(submitted.entry);
        if (!source || !KuloUserEntry.is(source) || source.conversationId !== conv.id) return;
        const work = orderedWorkspaceTickets(st, source, active.cursor, active.author.id);
        for (const task of work ?? []) {
          if (["queued", "running", "pausing"].includes(task.status) || task.finalRelay?.state === "pending") return;
          if (task.status === "waiting" && task.latestReport?.state !== "blocked") return;
          const report = task.latestReport;
          if (task.status !== "ready" || report?.state !== "ready" || report.readOnlyViolation ||
            !(report.deliverable?.trim() || report.attachments?.length || report.overflowAsset) ||
            !task.finalRelay || !await isWorkerRelayCommitted(tx, task.id, task.finalRelay.key)) return { interrupted: true } as const;
        }
        // An idle transition may be caused by an abort, a failed run, or a write-only
        // ACP submission. Advance only after a completed answer for this exact member.
        if (!await answeredWorkspaceTurn(tx, conv.id, source.id, active.cursor, work?.length === 0)) return { interrupted: true } as const;
        const current = this.#route(st, t)?.members.find(m => m.id === nextId);
        if (!current) throw assistantConflict();
        const member = workspaceAtEffort(current, active.remainingEfforts?.[0]);
        const author = workspaceAuthor(member);
        const mb = await this.#validateModel(member.assistant, member.id);
        const project = await chatProjectScope(tx, t, undefined, typeof source.data.projectScope === "string" ? source.data.projectScope : null);
        if ((t.targetDeviceId ?? "") !== (source.data.targetDeviceId ?? "")) throw assistantConflict();
        const cursor = active.cursor + 1;
        const requestId = `kulo:workspace:${cid}:${active.sourceSubmissionId}:${cursor}`;
        if (await tx.submissionByRequest(conv.id, requestId)) return;
        const handover = await this.#configureWorkspace(tx, st, t, author, member.assistant, project, false);
        const cap = source.data.agentDispatchIntent;
        const received = source.data.workspaceReceivedId;
        const facts = active.passages && typeof received === "number"
          && await groupContext(tx, st, cid, author.id, project, this.#red, received, undefined, active.passages);
        const promptText = [facts, replyContext(source.data.text, source.data.replyTo), cap?.targets.length ? agentIntentCtx(cap) : ""].filter(Boolean).join("\n\n");
        const attachmentIds = source.data.attachments.map(a => a.id);
        const sentAt = typeof source.data.createdAt === "number" ? source.data.createdAt : Date.now();
        const { content } = this.#d.uploads.buildMultimodalContent(
          `${promptText}\n\n[KULO_MESSAGE_SOURCE]\n${JSON.stringify(formatLocalMessageTimestamp(sentAt))}`, attachmentIds,
        );
        const entry = {
          kind: WORKSPACE_REPLY,
          data: compact({ workspaceAuthor: author, cursor, sourceEntryId: Number(source.id),
            workspaceReceivedId: source.data.workspaceReceivedId, projectScope: project }) as unknown as D.JsonObject,
        };
        const nextSub = await conv.admit(tx, mb ? { type: "write", requestId, entry } : { type: "input", requestId, content, entry });
        await handover?.();
        active.author = author;
        active.remaining.shift();
        if (!active.remaining.length) delete active.passages;
        active.remainingEfforts?.shift();
        active.cursor = cursor;
        registerWorkspaceRun(st, cid, Number(source.data.workspaceReceivedId ?? source.id), +nextSub);
        const handoffs = mb ? await reserveExternal(tx, cid, [+nextSub]) : undefined;
        return { mb, handoffs, requestId, promptText, attachmentIds, sentAt, project, inputEntryId: Number(source.id), revision: active.revision };
      }, ctx);
      if (!next) return;
      if ("interrupted" in next) return this.#cancelWaiting(tid, cid, batch, ctx);
      this.#d.runtimeGates.resumeIfNotRecovering();
      if (next.mb) {
        this.#brain()!.enqueueTurn({
          topicId: tid, conversationId: cid, handoffs: next.handoffs, inputEntryId: next.inputEntryId, expectedProjectScope: next.project,
          expectedAssistantRevision: next.revision, promptText: next.promptText, attachmentIds: next.attachmentIds,
          receivedAt: next.sentAt, requestId: next.requestId, whenBusy: "followUp",
        });
      }
      this.#d.topics.refreshContent(c);
    }).catch(async err => {
      if (ctx.abortSignal?.aborted) return;
      console.warn("[KuloChat] Cannot resume group replies", tid, this.#red(err instanceof Error ? err.message : String(err)));
      if (pending) await this.#cancelWaiting(tid, cid, pending, ctx).catch(() => console.warn("[KuloChat] Unable to settle group replies", tid));
    }).finally(() => this.inbox.kick(tid, cid));
  }
  async #cancelWaiting(tid: string, cid: number, pending: { sourceSubmissionId: number; cursor: number }, ctx: Ctx) {
    await this.#tx(async tx => {
      const st = await tx.doc(S.KuloStateDoc);
      const t = st.topics?.[tid];
      const active = st.workspaceReplies?.[String(cid)];
      if (!active?.remaining.length || pending.sourceSubmissionId !== active.sourceSubmissionId || pending.cursor !== active.cursor
        || !t || t.conversationId !== cid || t.deletedAt != null || await this.#isBusyTx(tx, cid)) return;
      const names = active.remaining.map(id => id === "kulo" ? this.#d.settingsStore.getAgentName() : st.workspaceAgents?.[id]?.name).filter(Boolean);
      await closeGroupQueue(tx, cid, active.sourceSubmissionId, active.remaining, "handoff_interrupted");
      active.remaining = [];
      delete active.remainingEfforts;
      await tx.appendEntry(cid as ConvId, {
        kind: WORKSPACE_INTERRUPTED,
        data: { text: `本轮回复中断，${names.join("、") || "其他成员"} 尚未回复。请用 @ 重新点名。`, createdAt: Date.now() },
      });
    }, ctx);
  }
  abortForegroundTurn(tid = "root", ctx: Ctx = BG, intent?: DR.DeliveryIntent, expCid?: number, source?: ChatMessageSource) {
    return this.#deliver(tid, intent, ctx, (r) => this.#abort(tid, ctx, intent, r, expCid, source), async () => {});
  }
  async #abort(tid: string, ctx: Ctx, intent?: DR.DeliveryIntent, prior?: Readonly<DR.DeliveryReceipt>, expCid?: number, source?: ChatMessageSource) {
    const c = await this.#watchExpected(tid, ctx, expCid, "旧停止指令已忽略。", prior?.phase === "admitted");
    const conv = c.conversation;
    const cid = Number(conv.id);
    if (!prior && (await this.members.control(c, intent, ctx) || await this.inbox.abort(c, intent, ctx))) return;
    const tk = prior?.phase === "admitted" ? prior.continuation.taskId : await this.#tx(async (tx) => {
      if (intent && (await tx.submissionByRequest(conv.id, intent.id))) conflict();
      const st = await tx.doc(S.KuloStateDoc);
      const topic = assertTopic(st, tid, { allowArchived: true, expectedCid: expCid, sfx: "旧停止指令已忽略。" });
      await this.#assertTurn(tx, topic, intent);
      await blockPastRecovery(tx, conv.id);
      await invalidateSpeechInTx(tx, cid); await discardInputInTx(tx, cid, "aborted");
      const run = st.workspaceRuns?.[String(cid)];
      if (run) run.stopped = true;
      const batch = st.workspaceReplies?.[String(cid)];
      if (batch?.remaining.length) await closeGroupQueue(tx, cid, batch.sourceSubmissionId, batch.remaining, "aborted");
      if (batch) { batch.remaining = []; delete batch.remainingEfforts; }
      const act = (await tx.doc(D.LiveDoc, conv.id)).run?.taskId;
      st.pausedChats ??= {};
      st.pausedChats[String(cid)] ??= [];
      await DR.writeDeliveryReceipt(tx, intent, { topicId: tid, conversationId: cid }, act == null ? "complete" : "admitted", act == null ? {} : { taskId: Number(act) });
      return act;
    }, ctx);
    let sd = false;
    if (typeof tk === "number" && (await this.#d.harness.snapshot(D.LiveDoc, conv.id, ctx))?.run?.taskId === tk) {
      await this.#d.harness.abortTask(tk as never, ctx);
      await this.#d.harness.waitForTask(tk as never, ctx);
      sd = true;
    }
    const br = this.#brain();
    const sb = br?.isBusy(cid) ? await br.abortConversation(cid) : false;
    await this.#tx(async (tx) => {
      const set = sd && typeof tk === "number" ? await tx.task(tk as never) : undefined;
      if ((set?.state.status === "terminal" && set.state.outcome.status === "aborted") || sb) {
        const lid = await tx.latestEntryId(conv.id);
        const le = lid == null ? undefined : await tx.entry(lid);
        if (!le || !TurnAbortedEntry.is(le) || (typeof tk === "number" && le.data.abortedTaskId !== tk)) {
          await tx.appendEntry(conv.id, buildTurnAbortedEntryDraft(compact({
            abortedAt: Date.now(), abortedTaskId: typeof tk === "number" && sd ? tk : undefined, source, redact: this.#red,
          })));
        }
      }
      await DR.writeDeliveryReceipt(tx, intent, { topicId: tid, conversationId: cid });
    }, ctx);
    this.#d.topics.refreshContent(c);
  }
  retryTurn(tid = "root", reqId?: string, ctx: Ctx = BG, supIntent?: DR.DeliveryIntent, expCid?: number) {
    const intent = supIntent ?? DR.clientDeliveryIntent(compact({ type: "chat.retry" as const, topicId: tid, requestId: reqId, expectedConversationId: expCid }));
    return this.#deliver(tid, intent, ctx, () => this.#retry(tid, reqId, ctx, intent, expCid, !!supIntent), async (r) => ({ retried: r.continuation.retried === true }));
  }
  async #retry(tid: string, reqId: string | undefined, ctx: Ctx, intent?: DR.DeliveryIntent, expCid?: number, client = false) {
    const c = await this.#watchExpected(tid, ctx, expCid, "旧重试指令已忽略。");
    const conv = c.conversation, cid = Number(conv.id);
    if (await this.members.control(c, intent, ctx, true)) return { retried: true };
    const checkRetry = async (tx: D.Tx) => {
      const st = await tx.doc(S.KuloStateDoc);
      const t = assertTopic(st, tid, {
        archivedMsg: "会话已归档，请还原后再重试。", expectedCid: cid, sfx: "旧重试指令已忽略。",
      });
      if (st.workspaceInbox?.[String(cid)]?.length) fail(409, "workspace_busy", "正在分拣消息。");
      if (!client && t.collaboration && (await workspaceAnchor(tx, conv.id))?.kind === WORKSPACE_INTERRUPTED) throw assistantConflict();
      if (client) await this.#assertTurn(tx, t, intent);
      await invalidateSpeechInTx(tx, cid); await discardInputInTx(tx, cid);
      await assertRetryGrant(tx, st, t, () => this.#route(st, t), (a, id) => this.#validateModel(a, id));
    };
    if (intent?.retryOf) {
      const result = await this.#tx(tx => retryOriginal(tx, conv, tid, intent, expCid,
        () => checkRetry(tx), () => this.#isBusyTx(tx, cid), this.#red), ctx);
      if (result.retried) this.#d.runtimeGates.resumeIfNotRecovering();
      return result;
    }
    if (this.#isMb(await this.#tx(tx => resolveConversationAssistant(tx, cid), ctx))) {
      let source: number | false | undefined;
      const retried = await this.#brain()!.retryConversation(tid, cid, ctx, async tx => {
        await checkRetry(tx); source = (await recordRetry(tx, cid, tid, intent, true)).source;
      });
      if (!retried) await this.#tx(async tx => { await checkRetry(tx); await recordRetry(tx, cid, tid, intent, false); }, ctx);
      if (source) this.members.retryPrimary(tid, cid, source);
      return { retried };
    }
    const { retried, source } = await this.#tx(async (tx) => {
      const target = await currentFailureTarget(tx, conv.id);
      if (target && (client || !intent)) return retryOriginal(tx, conv, tid, intent, cid,
        () => checkRetry(tx), () => this.#isBusyTx(tx, cid), this.#red, target);
      await checkRetry(tx);
      // A fresh Hub retry uses the operator's current device selection.
      // Queued client commands above must still match the original device.
      if (target) await recoveryContext(tx, conv.id, { ...target, through: Number(await tx.latestEntryId(conv.id)) }, this.#red, true);
      const pr = reqId ? await tx.submissionByRequest(conv.id, reqId) : undefined;
      if (pr && pr.type !== "continue") throw codeErr(MSG_RC, "request_intent_conflict", 409);
      const busy = !pr && Boolean((await tx.doc(D.LiveDoc, conv.id)).run);
      if (!pr && !busy) {
        const next = await retryInputs(tx, conv, reqId);
        const run = (await tx.doc(S.KuloStateDoc)).workspaceRuns?.[String(cid)];
        if (run?.failed) run.submissionId = +next;
      }
      return recordRetry(tx, cid, tid, intent, !busy);
    }, ctx);
    if (retried) {
      if (source) this.members.retryPrimary(tid, cid, source);
      this.#d.harness.resume();
      await this.#resumePaused(conv, ctx);
    }
    return { retried };
  }
  async #resumePaused(conv: D.Conversation, ctx: Ctx) {
    const k = String(conv.id);
    while (await this.#tx(async (tx) => {
      const st = await tx.doc(S.KuloStateDoc);
      const def = st.pausedChats?.[k];
      if (!def?.[0]) {
        if (def) delete st.pausedChats![k];
        return false;
      }
      const n = normalizePausedAutomaticDraft(def[0]);
      if (!await isWorkerRelayWakeCurrent(tx, n.requestId, Number(conv.id))) {
        def.shift();
        return true;
      }
      const mb = P.isMainBrainProviderId(this.#d.settingsStore.get().model?.mainBrain?.provider);
      const owner = n.requestId ? await relayAssistantForRequest(tx, Number(conv.id), n.requestId) : undefined;
      if (shouldSubmitAsContextOnlyWrite(mb, Number(conv.id), st, owner)) {
        if (!n.requestId || !(await tx.submissionByRequest(conv.id, n.requestId))) {
          await conv.admit(tx, compact({
            type: "write" as const, requestId: n.requestId,
            entry: buildContextOnlyWriteEntry(extractDraftText(n.content), S.CoordinatorEventEntry.kind, compact({
              ...asRecord(n.entry?.data),
              ...(n.entry?.kind === S.WorkerRelayEntry.kind ? { requestId: n.requestId, sourceEntryKind: n.entry.kind } : {}),
            })),
          }));
        }
      } else await conv.admit(tx, n);
      if (n.entry?.kind === S.WorkerRelayEntry.kind && asRecord(n.entry.data)?.ordinaryRelay) {
        recordOrdinaryRelay(st, Number(conv.id), Date.now());
      }
      def.shift();
      return true;
    }, ctx)) { /* drain */ }
  }
}
