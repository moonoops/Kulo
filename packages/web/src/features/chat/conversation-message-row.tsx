import { memo, useEffect, useMemo, useState, type ReactNode } from "react";
import { Disclosure } from "@heroui/react";
import type { ChatReplyReference, LiveStreamState, UiCardSnapshot, UiValues } from "@kulo/protocol";
import { useI18n } from "../../kulo-i18n";
import type { PreviewableImage } from "./asset-preview";
import { submissionKey, type ChatViewItem, type PendingSubmissionBackup } from "./chat-submissions";
import { ConnectedMessageContent } from "./connected-message-content";
import { conversationTurnId, isConversationTurn } from "./conversation-outline-model";
import { UserDeliveryStatus, visibleChatDeliveryLabel } from "./delivery-status";
import { resolveLiveWaitStatus } from "./live-status";
import { MessageMotion, messageMotionKey, responseMotionScopes, StreamingMessage } from "./message-motion";
import { liveResponseMessageId } from "./response-messages";
import { KuloThinkingIndicator } from "./thinking-indicator";
import { ChatToolStepList } from "./tool-step-list";
import { VoiceCallSummaryCard } from "./voice-call-summary-card";

const isSkipped = (role: string) => role === "dispatch" || role === "relay";

export function localizeSystemNoteText(text: string, t: (zh: string, en: string) => string): string {
  const s = text.trim();
  if (s === "已压缩早期上下文") return t("已压缩早期上下文", "Earlier context compacted");
  if (s === "已停止回复") return t("已停止回复", "Stopped replying");
  if (s.startsWith("已停止回复 · ")) {
    const dev = s.slice(8).trim();
    return dev ? t(`已停止回复 · ${dev}`, `Stopped replying · ${dev}`) : t("已停止回复", "Stopped replying");
  }
  return text;
}

export function KuloLiveWaitRow({ live, topicKey, showProcess }: { live: LiveStreamState; topicKey: string; showProcess: boolean }) {
  const waiting = Boolean(live.busy && !live.streamingText && !live.retrying && !live.activeTools.length && !live.streamingThinking?.trim());
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (!waiting) return setElapsed(0);
    const t0 = Date.now();
    const id = setInterval(() => setElapsed(Math.floor((Date.now() - t0) / 1000)), 1000);
    return () => clearInterval(id);
  }, [waiting, topicKey]);
  const st = resolveLiveWaitStatus(live, { elapsedSeconds: elapsed, showProcess });
  return (
    <div className="flex items-center gap-2.5 py-2 text-xs text-muted">
      <KuloThinkingIndicator decorative={Boolean(st.label)} />
      {st.label && (
        <span className="inline-flex min-w-0 items-baseline truncate">
          <span role="status" aria-live="polite" className="truncate">{st.label}</span>
          {st.elapsedSuffix && <span aria-hidden="true" className="shrink-0 tabular-nums">{st.elapsedSuffix}</span>}
        </span>
      )}
    </div>
  );
}

interface RowSharedProps {
  activeTopicId: string; agentName: string; connected: boolean; deliveryScope?: string; showProcess: boolean; outboxReady: boolean;
  onPreviewImage: (image: PreviewableImage) => void; onReply: (reply: ChatReplyReference) => void;
  onSideQuestion: (input: { quoteSnippet: string; sourceMessageId?: number }) => void; onNavigateReply: (messageId: number) => void;
  onRetrySubmission: (target: PendingSubmissionBackup) => void; onEditSubmission: (target: PendingSubmissionBackup) => void;
  onResumePaused: () => void; onAdjustCard: (card: UiCardSnapshot, values: UiValues) => void;
}
export interface ConversationMessageRowProps extends RowSharedProps {
  item: ChatViewItem; motionKey: string; animateEntry: boolean; deliveryStatus?: string;
  backup?: PendingSubmissionBackup; editing: boolean; isLastPaused: boolean;
  resumingPaused: boolean; liveBusy: boolean; isLiveTurn: boolean; activeToolIds?: ReadonlySet<string>; trailingContent?: ReactNode;
}

export const ConversationMessageRow = memo(function ConversationMessageRow(p: ConversationMessageRowProps) {
  const { t } = useI18n();
  const { item, activeTopicId: tid, showProcess: proc, motionKey, animateEntry, isLiveTurn } = p;
  const contentProps = {
    item, connected: p.connected, conversationKey: tid, deliveryScope: p.deliveryScope,
    onPreviewImage: p.onPreviewImage, onReply: p.onReply, onSideQuestion: p.onSideQuestion, onNavigateReply: p.onNavigateReply,
  };
  if (item.role === "user") {
    if (!isConversationTurn(item)) return null;
    return (
      <div
        id={conversationTurnId(tid, item.id)} data-message-id={item.id} data-role="user" tabIndex={-1}
        data-request-id={item.requestId} data-delivery={item.clientSubmission?.state ?? item.delivery}
        className="kulo-message-target flex flex-col items-end gap-1.5"
      >
        <MessageMotion className="w-full" scopeKey={motionKey} animateEntry={animateEntry}><ConnectedMessageContent {...contentProps} /></MessageMotion>
        <UserDeliveryStatus item={item} status={p.deliveryStatus} backup={p.backup} outboxReady={p.outboxReady} editing={p.editing} isLastPaused={p.isLastPaused} resumingPaused={p.resumingPaused} liveBusy={p.liveBusy} onRetry={p.onRetrySubmission} onEdit={p.onEditSubmission} onResumePaused={p.onResumePaused} />
      </div>
    );
  }
  if (isSkipped(item.role)) return null;
  if (item.role === "system_note") {
    return item.voiceSummary
      ? <div data-message-id={item.id} className="w-full"><VoiceCallSummaryCard summary={item.voiceSummary} topicId={tid} agentName={p.agentName} /></div>
      : <div className="max-w-full self-center break-words rounded-2xl bg-surface-secondary px-3 py-1 text-center text-xs text-muted">{localizeSystemNoteText(item.text, t)}</div>;
  }
  if (!(item.text || item.parts?.length || item.attachments?.length || (proc && (item.thinking || item.toolCalls?.length)))) return null;
  return (
    <div data-message-id={item.id} tabIndex={-1} className="kulo-message-target">
      <MessageMotion as="article" scopeKey={motionKey} animateEntry={animateEntry} className="flex flex-col gap-2.5">
        {proc && item.thinking && (
          <Disclosure className="rounded-xl border border-border bg-surface-secondary px-3 py-2">
            <Disclosure.Heading>
              <Disclosure.Trigger className="flex items-center gap-1.5 text-xs font-medium text-muted hover:text-foreground">
                <Disclosure.Indicator />{t("思考过程", "Thinking")}
              </Disclosure.Trigger>
            </Disclosure.Heading>
            <Disclosure.Content>
              <Disclosure.Body className="mt-1.5">
                <pre className="scrollbar max-h-56 overflow-auto whitespace-pre-wrap break-words font-mono text-xs text-muted">{item.thinking}</pre>
              </Disclosure.Body>
            </Disclosure.Content>
          </Disclosure>
        )}
        {proc && item.toolCalls?.length ? <ChatToolStepList toolCalls={item.toolCalls} activeToolIds={isLiveTurn ? p.activeToolIds : undefined} liveBusy={isLiveTurn} /> : null}
        <ConnectedMessageContent {...contentProps} trailingContent={p.trailingContent} onAdjust={p.onAdjustCard} />
      </MessageMotion>
    </div>
  );
});

export interface ConversationMessageListProps extends RowSharedProps {
  responseMessages: readonly ChatViewItem[]; pendingMessages: readonly ChatViewItem[]; pendingSubmissions: readonly PendingSubmissionBackup[];
  viewingHistory: boolean; live: LiveStreamState; deliveryStatusNow: number; lastPausedMessageId?: number; resumingQueuedTopic?: string;
  animateMessageEntry: (item: ChatViewItem) => boolean; animateLiveEntry: boolean; isEditingSubmission: (backup: PendingSubmissionBackup) => boolean;
}

export function ConversationMessageList(p: ConversationMessageListProps) {
  const { responseMessages, pendingMessages, pendingSubmissions, viewingHistory, live, deliveryStatusNow, lastPausedMessageId, resumingQueuedTopic, animateMessageEntry, animateLiveEntry, isEditingSubmission, ...shared } = p;
  const { activeTopicId: tid, showProcess: proc } = shared;
  const liveId = !viewingHistory ? liveResponseMessageId(responseMessages, live) : undefined;
  const toolIds = useMemo(() => new Set(live.activeTools.map((x) => x.callId)), [live.activeTools]);
  const scopes = useMemo(() => responseMotionScopes(responseMessages, pendingMessages, live), [responseMessages, pendingMessages, live.responseId]);
  const pendingMap = useMemo(() => new Map(pendingSubmissions.map((s) => [submissionKey(s), s])), [pendingSubmissions]);
  const liveNode = !viewingHistory && live.busy ? (
    <MessageMotion key={scopes.live} as={liveId === undefined ? "article" : "div"} className="flex flex-col gap-2" scopeKey={scopes.live} animateEntry={animateLiveEntry && liveId === undefined}>
      {live.streamingText ? <StreamingMessage text={live.streamingText} onPreviewImage={shared.onPreviewImage} /> : <KuloLiveWaitRow live={live} topicKey={tid} showProcess={proc} />}
    </MessageMotion>
  ) : null;
  const renderRow = (item: ChatViewItem) => {
    if (isSkipped(item.role)) return null;
    const user = item.role === "user";
    const sys = item.role === "system_note";
    const asst = !user && !sys;
    const rowKey = sys ? item.id : user ? messageMotionKey(item) : (scopes.messages.get(item.id) ?? messageMotionKey(item));
    const backup = user && item.clientSubmission ? pendingMap.get(item.clientSubmission.key) : undefined;
    const paused = user && item.id === lastPausedMessageId;
    const isLive = Boolean(asst && proc && item.toolCalls?.length && !viewingHistory && live.busy
      && (item.id === liveId || (live.responseId !== undefined && item.responseId === live.responseId) || item.toolCalls.some((tc) => toolIds.has(tc.id))));
    return (
      <ConversationMessageRow
        key={rowKey} {...shared} item={item} motionKey={String(rowKey)} animateEntry={animateMessageEntry(item)}
        deliveryStatus={user ? visibleChatDeliveryLabel(item, shared.connected, deliveryStatusNow) : undefined}
        backup={backup} editing={Boolean(backup && isEditingSubmission(backup))} isLastPaused={paused}
        resumingPaused={paused && resumingQueuedTopic === tid} liveBusy={paused && live.busy}
        isLiveTurn={isLive} activeToolIds={isLive ? toolIds : undefined}
        trailingContent={asst && item.id === liveId ? liveNode : undefined}
      />
    );
  };
  return <>{responseMessages.map(renderRow)}{liveId !== undefined ? null : liveNode}{pendingMessages.map(renderRow)}</>;
}
