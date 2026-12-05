import { memo, useMemo, type ReactNode } from "react";
import { Disclosure } from "@heroui/react";
import type { ChatReplyReference, LiveStreamState, UiCardSnapshot, UiValues } from "@kulo/protocol";
import { useI18n } from "../../kulo-i18n";
import type { PreviewableImage } from "./asset-preview";
import { submissionKey, type ChatViewItem, type PendingSubmissionBackup } from "./chat-submissions";
import { ConnectedMessageContent } from "./connected-message-content";
import { conversationTurnId, isConversationTurn } from "./conversation-outline-model";
import { UserDeliveryStatus, visibleChatDeliveryLabel } from "./delivery-status";
import { KuloLiveWaitRow } from "./live-wait-row";
import { MessageMotion, messageMotionKey, responseMotionScopes, StreamingMessage } from "./message-motion";
import { liveResponseMessageId } from "./response-messages";
import { ChatToolStepList } from "./tool-step-list";
import { VoiceCallSummaryCard } from "./voice-call-summary-card";

export function localizeSystemNoteText(
  text: string,
  t: (zh: string, en: string) => string,
): string {
  const trimmed = text.trim();
  if (trimmed === "已压缩早期上下文") {
    return t("已压缩早期上下文", "Earlier context compacted");
  }
  if (trimmed === "已停止回复") {
    return t("已停止回复", "Stopped replying");
  }
  if (trimmed.startsWith("已停止回复 · ")) {
    const device = trimmed.slice("已停止回复 · ".length).trim();
    return device
      ? t(`已停止回复 · ${device}`, `Stopped replying · ${device}`)
      : t("已停止回复", "Stopped replying");
  }
  return text;
}

export interface ConversationMessageRowProps {
  item: ChatViewItem;
  activeTopicId: string;
  agentName: string;
  connected: boolean;
  deliveryScope?: string;
  showProcess: boolean;
  motionKey: string;
  animateEntry: boolean;
  deliveryStatus?: string;
  backup?: PendingSubmissionBackup;
  outboxReady: boolean;
  editing: boolean;
  isLastPaused: boolean;
  resumingPaused: boolean;
  liveBusy: boolean;
  isLiveTurn: boolean;
  activeToolIds?: ReadonlySet<string>;
  trailingContent?: ReactNode;
  onPreviewImage: (image: PreviewableImage) => void;
  onReply: (reply: ChatReplyReference) => void;
  onSideQuestion: (input: { quoteSnippet: string; sourceMessageId?: number }) => void;
  onNavigateReply: (messageId: number) => void;
  onRetrySubmission: (target: PendingSubmissionBackup) => void;
  onEditSubmission: (target: PendingSubmissionBackup) => void;
  onResumePaused: () => void;
  onAdjustCard: (card: UiCardSnapshot, values: UiValues) => void;
}

export const ConversationMessageRow = memo(function ConversationMessageRow({
  item,
  activeTopicId,
  agentName,
  connected,
  deliveryScope,
  showProcess,
  motionKey,
  animateEntry,
  deliveryStatus,
  backup,
  outboxReady,
  editing,
  isLastPaused,
  resumingPaused,
  liveBusy,
  isLiveTurn,
  activeToolIds,
  trailingContent,
  onPreviewImage,
  onReply,
  onSideQuestion,
  onNavigateReply,
  onRetrySubmission,
  onEditSubmission,
  onResumePaused,
  onAdjustCard,
}: ConversationMessageRowProps) {
  const { t } = useI18n();

  if (item.role === "user") {
    if (!isConversationTurn(item)) return null;
    const state = item.clientSubmission?.state;
    return (
      <div
        id={conversationTurnId(activeTopicId, item.id)}
        data-message-id={item.id}
        data-role="user"
        tabIndex={-1}
        data-request-id={item.requestId}
        data-delivery={state ?? item.delivery}
        className="kulo-message-target flex flex-col items-end gap-1.5"
      >
        <MessageMotion className="w-full" scopeKey={motionKey} animateEntry={animateEntry}>
          <ConnectedMessageContent
            item={item}
            connected={connected}
            conversationKey={activeTopicId}
            deliveryScope={deliveryScope}
            onPreviewImage={onPreviewImage}
            onReply={onReply}
            onSideQuestion={onSideQuestion}
            onNavigateReply={onNavigateReply}
          />
        </MessageMotion>
        <UserDeliveryStatus
          item={item}
          status={deliveryStatus}
          backup={backup}
          outboxReady={outboxReady}
          editing={editing}
          isLastPaused={isLastPaused}
          resumingPaused={resumingPaused}
          liveBusy={liveBusy}
          onRetry={onRetrySubmission}
          onEdit={onEditSubmission}
          onResumePaused={onResumePaused}
        />
      </div>
    );
  }

  if (item.role === "dispatch" || item.role === "relay") {
    return null;
  }

  if (item.role === "system_note") {
    if (item.voiceSummary) {
      return (
        <div data-message-id={item.id} className="w-full">
          <VoiceCallSummaryCard summary={item.voiceSummary} topicId={activeTopicId} agentName={agentName} />
        </div>
      );
    }
    return (
      <div className="max-w-full self-center break-words rounded-2xl bg-surface-secondary px-3 py-1 text-center text-xs text-muted">
        {localizeSystemNoteText(item.text, t)}
      </div>
    );
  }

  const hasVisibleContent =
    Boolean(item.text || item.parts?.length || item.attachments?.length) ||
    (showProcess && Boolean(item.thinking || item.toolCalls?.length));
  if (!hasVisibleContent) return null;

  return (
    <div data-message-id={item.id} tabIndex={-1} className="kulo-message-target">
      <MessageMotion as="article" scopeKey={motionKey} animateEntry={animateEntry} className="flex flex-col gap-2.5">
        {showProcess && item.thinking && (
          <Disclosure className="rounded-xl border border-border bg-surface-secondary px-3 py-2">
            <Disclosure.Heading>
              <Disclosure.Trigger className="flex items-center gap-1.5 text-xs font-medium text-muted hover:text-foreground">
                <Disclosure.Indicator />
                {t("思考过程", "Thinking")}
              </Disclosure.Trigger>
            </Disclosure.Heading>
            <Disclosure.Content>
              <Disclosure.Body className="mt-1.5">
                <pre className="scrollbar max-h-56 overflow-auto whitespace-pre-wrap break-words font-mono text-xs text-muted">
                  {item.thinking}
                </pre>
              </Disclosure.Body>
            </Disclosure.Content>
          </Disclosure>
        )}
        {showProcess && item.toolCalls && item.toolCalls.length > 0 && (
          <ChatToolStepList
            toolCalls={item.toolCalls}
            activeToolIds={isLiveTurn ? activeToolIds : undefined}
            liveBusy={isLiveTurn}
          />
        )}
        <ConnectedMessageContent
          item={item}
          connected={connected}
          conversationKey={activeTopicId}
          deliveryScope={deliveryScope}
          onPreviewImage={onPreviewImage}
          onReply={onReply}
          onSideQuestion={onSideQuestion}
          onNavigateReply={onNavigateReply}
          trailingContent={trailingContent}
          onAdjust={onAdjustCard}
        />
      </MessageMotion>
    </div>
  );
});

export interface ConversationMessageListProps {
  responseMessages: readonly ChatViewItem[];
  pendingMessages: readonly ChatViewItem[];
  pendingSubmissions: readonly PendingSubmissionBackup[];
  activeTopicId: string;
  agentName: string;
  connected: boolean;
  deliveryScope?: string;
  showProcess: boolean;
  viewingHistory: boolean;
  live: LiveStreamState;
  outboxReady: boolean;
  deliveryStatusNow: number;
  lastPausedMessageId?: number;
  resumingQueuedTopic?: string;
  animateMessageEntry: (item: ChatViewItem) => boolean;
  animateLiveEntry: boolean;
  isEditingSubmission: (backup: PendingSubmissionBackup) => boolean;
  onPreviewImage: (image: PreviewableImage) => void;
  onReply: (reply: ChatReplyReference) => void;
  onSideQuestion: (input: { quoteSnippet: string; sourceMessageId?: number }) => void;
  onNavigateReply: (messageId: number) => void;
  onRetrySubmission: (target: PendingSubmissionBackup) => void;
  onEditSubmission: (target: PendingSubmissionBackup) => void;
  onResumePaused: () => void;
  onAdjustCard: (card: UiCardSnapshot, values: UiValues) => void;
}

export function ConversationMessageList({
  responseMessages,
  pendingMessages,
  pendingSubmissions,
  activeTopicId,
  agentName,
  connected,
  deliveryScope,
  showProcess,
  viewingHistory,
  live,
  outboxReady,
  deliveryStatusNow,
  lastPausedMessageId,
  resumingQueuedTopic,
  animateMessageEntry,
  animateLiveEntry,
  isEditingSubmission,
  onPreviewImage,
  onReply,
  onSideQuestion,
  onNavigateReply,
  onRetrySubmission,
  onEditSubmission,
  onResumePaused,
  onAdjustCard,
}: ConversationMessageListProps) {
  const liveMessageId = !viewingHistory ? liveResponseMessageId(responseMessages, live) : undefined;
  const activeToolIds = useMemo(
    () => new Set(live.activeTools.map((tool) => tool.callId)),
    [live.activeTools],
  );
  const responseScopes = useMemo(
    () => responseMotionScopes(responseMessages, pendingMessages, live),
    [responseMessages, pendingMessages, live.responseId],
  );
  const pendingSubmissionsByKey = useMemo(
    () => new Map(pendingSubmissions.map((submission) => [submissionKey(submission), submission])),
    [pendingSubmissions],
  );

  const liveResponseNode = !viewingHistory && live.busy ? (
    <MessageMotion
      key={responseScopes.live}
      as={liveMessageId === undefined ? "article" : "div"}
      className="flex flex-col gap-2"
      scopeKey={responseScopes.live}
      animateEntry={animateLiveEntry && liveMessageId === undefined}
    >
      {live.streamingText ? (
        <StreamingMessage text={live.streamingText} onPreviewImage={onPreviewImage} />
      ) : (
        <KuloLiveWaitRow live={live} topicKey={activeTopicId} showProcess={showProcess} />
      )}
    </MessageMotion>
  ) : null;

  const renderRow = (item: ChatViewItem) => {
    if (item.role === "dispatch" || item.role === "relay") return null;
    const isUser = item.role === "user";
    const rowKey = item.role === "system_note"
      ? item.id
      : isUser
        ? messageMotionKey(item)
        : (responseScopes.messages.get(item.id) ?? messageMotionKey(item));
    const backup = isUser && item.clientSubmission ? pendingSubmissionsByKey.get(item.clientSubmission.key) : undefined;
    const isLastPaused = isUser && item.id === lastPausedMessageId;
    const isLiveTurn = Boolean(
      !isUser &&
      item.role !== "system_note" &&
      showProcess &&
      item.toolCalls?.length &&
      !viewingHistory &&
      live.busy &&
      (item.id === liveMessageId ||
        (live.responseId !== undefined && item.responseId === live.responseId) ||
        item.toolCalls.some((tc) => activeToolIds.has(tc.id))),
    );
    return (
      <ConversationMessageRow
        key={rowKey}
        item={item}
        activeTopicId={activeTopicId}
        agentName={agentName}
        connected={connected}
        deliveryScope={deliveryScope}
        showProcess={showProcess}
        motionKey={String(rowKey)}
        animateEntry={animateMessageEntry(item)}
        deliveryStatus={isUser ? visibleChatDeliveryLabel(item, connected, deliveryStatusNow) : undefined}
        backup={backup}
        outboxReady={outboxReady}
        editing={Boolean(backup && isEditingSubmission(backup))}
        isLastPaused={isLastPaused}
        resumingPaused={isLastPaused && resumingQueuedTopic === activeTopicId}
        liveBusy={isLastPaused && live.busy}
        isLiveTurn={isLiveTurn}
        activeToolIds={isLiveTurn ? activeToolIds : undefined}
        trailingContent={!isUser && item.role !== "system_note" && item.id === liveMessageId ? liveResponseNode : undefined}
        onPreviewImage={onPreviewImage}
        onReply={onReply}
        onSideQuestion={onSideQuestion}
        onNavigateReply={onNavigateReply}
        onRetrySubmission={onRetrySubmission}
        onEditSubmission={onEditSubmission}
        onResumePaused={onResumePaused}
        onAdjustCard={onAdjustCard}
      />
    );
  };

  return (
    <>
      {responseMessages.map(renderRow)}
      {liveMessageId !== undefined ? null : liveResponseNode}
      {pendingMessages.map(renderRow)}
    </>
  );
}
