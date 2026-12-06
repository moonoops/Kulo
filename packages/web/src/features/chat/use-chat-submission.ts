import { useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import { parseBtwCommand, redactSecrets, type ChatAttachment, type ChatReplyReference, type ClientToHubMessage, type TicketCardView, type TopicSummary } from "@kulo/protocol";
import { KuloWsDisconnectedError, type TicketDetailSnapshot } from "../../kulo-api";
import type { DraftAttachment } from "../../kulo-composer";
import { translate as t } from "../../kulo-i18n";
import { composerDraftKey } from "../tasks/task-navigation";
import { deriveDraftTopicTitle, type TopicDraftStore } from "../topics/topic-drafts";
import { consumePersistedDraft, submissionKey, type PendingSubmissionBackup, type SubmissionBackupInput } from "./chat-submissions";
import { getFrozenTargetUnavailableReason, resolveModalComposerRoute, type ModalFooterComposerTarget } from "./modal-footer-composer";
import { newDeliveryId, redactChatInvitation, type ReliableOutboxMetadata, type ReliableOutboxRecord } from "./reliable-outbox";
import { consumeReplyDraft, type ReplyDrafts } from "./reply-reference";
import { resolveFailedChatRetryEnvelope } from "./use-target-device-selection";
import type { TranscribeVoice } from "./voice-recorder";
import { transcribeVoiceRecording } from "./voice-transcription";

export interface UseChatSubmissionParams {
  connected: boolean; outboxReady: boolean; deliveryScope?: string; clientId: string;
  activeTopicId: string; activeTopic?: TopicSummary; topics?: readonly TopicSummary[]; rootConversationId?: number;
  projectedTicketId?: string; projectedTicketRef: MutableRefObject<string | undefined>;
  ticketById: Map<string, TicketCardView>; inspectedTicket: TicketDetailSnapshot | null;
  topicDrafts: TopicDraftStore; currentDraftKey: string; currentConversationDraftKey: string;
  currentDraft: string; currentReply?: ChatReplyReference; currentAttachments: DraftAttachment[];
  draftEditRevisionRef: MutableRefObject<number>;
  editingSubmissionRef: MutableRefObject<Map<string, { id: string; sequence: number; scope: string }>>;
  selectedTargetDeviceId: string; persistedTargetDeviceId: string;
  topicTargetOverrides: Record<string, string>; setTopicTargetOverrides: Dispatch<SetStateAction<Record<string, string>>>;
  waitForPendingTargetDevice?: (topicId: string) => Promise<void>;
  viewingHistory: boolean; clearMessageWindow: () => void;
  nearBottomRef: MutableRefObject<boolean>; setShowToBottom: Dispatch<SetStateAction<boolean>>;
  setComposerDrafts: Dispatch<SetStateAction<Record<string, string>>>; setReplyDrafts: Dispatch<SetStateAction<ReplyDrafts>>;
  removeAttachment: (draftKey: string, localId: string) => void;
  setActionError: Dispatch<SetStateAction<string | null>>; clearError: () => void;
  closeProjection: () => void; selectTopic: (topicId: string) => void;
  enqueueWs: (message: ClientToHubMessage, metadata?: ReliableOutboxMetadata, expectedScope?: string) => Promise<ReliableOutboxRecord>;
  retryQueuedWs: (id: string, scope?: string) => Promise<ReliableOutboxRecord>;
  waitForQueuedAck: (record: ReliableOutboxRecord) => Promise<unknown>;
  discardFailedWs?: (id: string, scope?: string) => Promise<void>;
  sendWsWithAck: (message: ClientToHubMessage) => Promise<unknown>;
  deviceJoin?: { submit: () => void };
  onSideQuestionSubmit?: (question: string) => Promise<boolean> | boolean;
}

const notReady = () => t("待发队列尚未就绪，输入草稿已保留", "The send queue is not ready. Your draft is saved.");
const errMsg = (e: unknown, fb: string) => (e instanceof Error ? e.message : fb);
const chatEnv = (topicId: string, content: string, ex?: { expectedConversationId?: number; replyTo?: ChatReplyReference; attachments?: ChatAttachment[]; targetDeviceId?: string }) => ({
  type: "chat.send" as const, topicId, content, requestId: newDeliveryId("web"), whenBusy: "steer" as const,
  ...(ex?.expectedConversationId !== undefined ? { expectedConversationId: ex.expectedConversationId } : {}),
  ...(ex?.replyTo ? { replyTo: ex.replyTo } : {}),
  ...(ex?.attachments?.length ? { attachments: ex.attachments } : {}),
  ...(ex?.targetDeviceId !== undefined ? { targetDeviceId: ex.targetDeviceId } : {}),
});
const steerEnv = (ticketId: string, text: string, ex?: { replyTo?: ChatReplyReference; attachments?: ChatAttachment[] }) => ({
  type: "ticket.steer" as const, ticketId, text, commandId: newDeliveryId("steer"),
  ...(ex?.replyTo ? { replyTo: ex.replyTo } : {}),
  ...(ex?.attachments?.length ? { attachments: ex.attachments } : {}),
});
const draftMeta = (topicId: string, rawUserText: string, draftKey = composerDraftKey(topicId), draftAttachments: DraftAttachment[] = []) =>
  ({ topicId, draftKey, rawUserText, draftAttachments });

export function useChatSubmission(p: UseChatSubmissionParams) {
  const refs = useRef({ flight: false, intent: undefined as string | undefined, resuming: new Set<string>() });
  const [resumingQueuedTopic, setResumingQueuedTopic] = useState<string>();
  const { setActionError, enqueueWs, waitForQueuedAck } = p;

  const projectedTicket = () => (p.projectedTicketId ? (p.ticketById.get(p.projectedTicketId) ?? (p.inspectedTicket?.ticket.id === p.projectedTicketId ? p.inspectedTicket.ticket : undefined)) : undefined);
  const ensureTopic = async (topicId: string, rawText: string, files: string[] = []) => {
    if (!p.topicDrafts.isLocal(topicId)) return topicId;
    const title = deriveDraftTopicTitle(redactSecrets(rawText), files);
    return (await p.topicDrafts.ensure(topicId, { ...(title ? { title } : {}), draft: true })).id;
  };
  const clearDraft = (key: string, text: string, reply?: ChatReplyReference, atts: DraftAttachment[] = []) => {
    p.setComposerDrafts((cur) => consumePersistedDraft(cur, key, text));
    p.setReplyDrafts((cur) => consumeReplyDraft(cur, key, reply));
    atts.forEach((a) => p.removeAttachment(key, a.localId));
  };

  const dispatchSubmissionWithAck = async (input: SubmissionBackupInput | PendingSubmissionBackup) => {
    await p.waitForPendingTargetDevice?.(input.topicId);
    const key = submissionKey(input);
    const backup = "localMessageId" in input ? input : undefined;
    const repl = backup ? resolveFailedChatRetryEnvelope({
      backup, activeTopicId: p.activeTopicId, isProjectTopic: Boolean(p.activeTopic?.projectId),
      selectedTargetDeviceId: p.selectedTargetDeviceId, persistedTargetDeviceId: p.persistedTargetDeviceId,
    }) : null;
    const replacesFailed = backup && repl ? { id: key, sequence: backup.localSequence!, scope: backup.outboxScope! }
      : backup ? undefined : p.editingSubmissionRef.current.get(p.currentDraftKey);
    const record = backup && !repl ? await p.retryQueuedWs(key, backup.outboxScope) : await enqueueWs(
      repl ?? input.envelope,
      { ...draftMeta(input.topicId, input.rawUserText, input.draftKey, input.draftAttachments), ...(replacesFailed ? { replacesFailed } : {}) },
      backup && repl ? backup.outboxScope : p.deliveryScope,
    );
    if (replacesFailed && !repl) p.editingSubmissionRef.current.delete(p.currentDraftKey);
    void waitForQueuedAck(record).catch((err: unknown) => {
      if (err && typeof err === "object" && "isDisconnect" in err) return;
      if (input.envelope.type === "ticket.steer") setActionError(errMsg(err, t("任务指令被中枢拒绝", "The hub rejected the task instruction")));
    });
    return record;
  };

  const resumeQueuedMessages = (topicId: string) => {
    if (!p.outboxReady || refs.current.resuming.has(topicId)) return;
    refs.current.resuming.add(topicId);
    setResumingQueuedTopic(topicId);
    void (async () => {
      await p.waitForPendingTargetDevice?.(topicId);
      await p.sendWsWithAck({ type: "chat.retry", topicId, ...(topicId === "root" && p.rootConversationId !== undefined ? { expectedConversationId: p.rootConversationId } : {}) });
    })()
      .catch((e) => setActionError(errMsg(e, t("继续处理失败", "Could not resume processing"))))
      .finally(() => {
        refs.current.resuming.delete(topicId);
        setResumingQueuedTopic((cur) => (cur === topicId ? undefined : cur));
      });
  };

  const submitMessage = async (overrideText?: string) => {
    const isDraft = overrideText === undefined;
    if (isDraft && p.deviceJoin) return p.deviceJoin.submit();
    if (refs.current.flight) return;
    setActionError(null);
    p.clearError();
    const srcReply = isDraft ? p.currentReply : undefined;
    const { content, replyTo } = redactChatInvitation(overrideText ?? p.currentDraft, srcReply);
    const raw = content.trim();
    const readyDrafts = isDraft ? p.currentAttachments.filter((a) => a.status === "ready" && Boolean(a.attachment)) : [];
    const attachments = readyDrafts.map((a) => a.attachment!);
    if ((isDraft && p.currentAttachments.some((a) => a.status === "uploading")) || (!raw && !attachments.length)) return;
    const btw = !p.projectedTicketId && isDraft && p.onSideQuestionSubmit ? parseBtwCommand(content) : { matched: false as const };
    if (btw.matched) {
      if (attachments.length) return setActionError(t("支线提问暂不支持附件，请移除附件后再试", "Side questions do not support attachments yet."));
      refs.current.flight = true;
      const [key, draft] = [p.currentDraftKey, p.currentDraft];
      try { if (await p.onSideQuestionSubmit!(btw.question)) clearDraft(key, draft, srcReply); }
      finally { refs.current.flight = false; }
      return;
    }
    const intent = JSON.stringify([p.currentDraftKey, p.draftEditRevisionRef.current, isDraft ? null : raw, readyDrafts.map((i) => i.localId), replyTo ?? null, p.selectedTargetDeviceId]);
    if (refs.current.intent === intent) return;
    if (!p.outboxReady) return setActionError(notReady());
    if (!p.projectedTicketId) {
      if (p.viewingHistory) p.clearMessageWindow();
      p.nearBottomRef.current = true;
      p.setShowToBottom(false);
    }
    refs.current.flight = true;
    const [srcKey, srcDraft] = [p.currentDraftKey, p.currentDraft];
    const consume = () => {
      refs.current.intent = intent;
      if (isDraft) clearDraft(srcKey, srcDraft, srcReply, readyDrafts);
    };
    const sendChat = (topicId: string, text: string, expectedConversationId?: number, targetDeviceId?: string) =>
      dispatchSubmissionWithAck({ ...draftMeta(topicId, text, composerDraftKey(topicId), readyDrafts), state: "sending", envelope: chatEnv(topicId, text, { expectedConversationId, replyTo, attachments, targetDeviceId }) });
    try {
      const ticket = projectedTicket();
      const targetTopic = p.projectedTicketId && isDraft ? (ticket?.originTopicId ?? "root") : await ensureTopic(p.activeTopicId, raw, attachments.map((a) => a.name));
      if (p.projectedTicketId && isDraft) {
        if (ticket?.status === "stopped" || ticket?.status === "closed") {
          await sendChat(targetTopic, `[关于任务「${ticket.title}」]${raw ? `\n${raw}` : ""}`, targetTopic === "root" ? p.rootConversationId : undefined);
          consume();
          if (p.projectedTicketRef.current === p.projectedTicketId) {
            p.closeProjection();
            if (targetTopic !== p.activeTopicId) p.selectTopic(targetTopic);
          }
          return;
        }
        await dispatchSubmissionWithAck({ ...draftMeta(targetTopic, raw, p.currentConversationDraftKey, readyDrafts), state: "sending", envelope: steerEnv(p.projectedTicketId, raw, { replyTo, attachments }) });
        return consume();
      }
      const convId = targetTopic === "root" ? (p.activeTopic?.id === "root" ? p.activeTopic.conversationId : p.rootConversationId) : undefined;
      const devId = !p.activeTopic?.projectId && (p.selectedTargetDeviceId !== "" || p.persistedTargetDeviceId !== "") ? p.selectedTargetDeviceId : undefined;
      await sendChat(targetTopic, raw, convId, devId);
      if (targetTopic !== p.activeTopicId && Object.hasOwn(p.topicTargetOverrides, p.activeTopicId)) {
        p.setTopicTargetOverrides((cur) => {
          const { [p.activeTopicId]: _old, ...rest } = cur;
          return p.selectedTargetDeviceId ? { ...rest, [targetTopic]: p.selectedTargetDeviceId } : rest;
        });
      }
      consume();
    } catch (e) {
      setActionError(errMsg(e, t("无法保存待发消息，草稿已保留", "Could not save the pending message. Your draft is saved.")));
    } finally { requestAnimationFrame(() => { refs.current.flight = false; }); }
  };

  const transcribeVoice: TranscribeVoice = async (recording, options) => {
    if (!p.connected) throw new KuloWsDisconnectedError(t("当前与中枢连接已断开，录音已保留", "Disconnected from the hub. Your recording is saved."));
    const topicId = p.projectedTicketId ? (projectedTicket()?.originTopicId ?? "root") : p.topicDrafts.isLocal(p.activeTopicId) ? undefined : p.activeTopicId;
    return transcribeVoiceRecording(recording, { topicId, clientId: p.clientId }, options);
  };

  const sendFrozen = async (
    target: ModalFooterComposerTarget, rawText: string, check: { topics?: readonly TopicSummary[]; tickets?: readonly TicketCardView[] },
    build: (raw: string) => Promise<{ envelope: ClientToHubMessage; metadata: ReliableOutboxMetadata }>,
  ) => {
    const unavailable = getFrozenTargetUnavailableReason(target, { connected: p.connected, ...check });
    if (unavailable) throw new Error(unavailable);
    if (!p.outboxReady) throw new Error(notReady());
    const raw = redactChatInvitation(rawText, undefined).content.trim();
    if (!raw) return;
    const { envelope, metadata } = await build(raw);
    const record = await enqueueWs(envelope, metadata, p.deliveryScope);
    try { await waitForQueuedAck(record); } catch (err) {
      void p.discardFailedWs?.(record.id, record.scope).catch(() => {});
      throw err;
    }
  };

  const sendToFrozenTopic = (target: ModalFooterComposerTarget, rawText: string) =>
    sendFrozen(target, rawText, { topics: p.topics }, async (raw) => {
      const topicId = await ensureTopic(target.topicId, raw);
      await p.waitForPendingTargetDevice?.(topicId);
      const label = target.targetKind === "file" ? target.fileLabel?.trim() : "";
      const text = label ? t(`[关于文件「${label}」]\n${raw}`, `[About file "${label}"]\n${raw}`) : raw;
      return { envelope: chatEnv(topicId, text, { expectedConversationId: target.conversationId }), metadata: draftMeta(topicId, text) };
    });

  const steerFrozenTicket = async (target: ModalFooterComposerTarget, rawText: string) => {
    if (resolveModalComposerRoute(target, "message") === "send_to_topic") return sendToFrozenTopic(target, rawText);
    if (!target.ticketId) throw new Error(t("原任务已不存在，输入草稿已保留", "The original task is no longer available. Your draft is saved."));
    return sendFrozen(target, rawText, { tickets: [...p.ticketById.values()] }, async (raw) => {
      const topicId = target.topicId || "root";
      return { envelope: steerEnv(target.ticketId!, raw), metadata: draftMeta(topicId, raw, composerDraftKey(topicId, target.ticketId)) };
    });
  };

  return { resumingQueuedTopic, dispatchSubmissionWithAck, resumeQueuedMessages, submitMessage, sendToFrozenTopic, steerFrozenTicket, transcribeVoice };
}
