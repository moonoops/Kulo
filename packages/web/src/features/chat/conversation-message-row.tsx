import { Fragment, memo, useEffect, useMemo, useState, type ReactNode, type RefCallback, type RefObject } from "react";
import { Chip, Disclosure, Spinner } from "@heroui/react";
import {
  getMessageParts, isReplyFailureNotice, type ChatDisplayItem, type ChatReplyReference, type KuloLanguage,
  type LiveStreamState, type ToolActionStatus, type TopicSummary, type UiCardSnapshot, type UiValues, type WorkspaceLiveTurn,
} from "@kulo/protocol";
import type { CatAppearance } from "../../components/cat-catalog";
import { useCatPreferences } from "../../components/cat-preferences";
import { UserAvatar } from "../../components/user-avatar";
import { useUserProfilePreferences, type UserAvatarValue } from "../../components/user-profile-preferences";
import { useI18n } from "../../kulo-i18n";
import { WorkspaceAvatar } from "../settings/workspace-avatar";
import { conversationDay } from "./conversation-day";
import type { PreviewableImage } from "./asset-preview";
import { GroupSender } from "./bubble-meta";
import { resolveChatGroupFlags, sameResponseAuthor, type BubbleSpeaker, type ChatGroupFlags } from "./chat-bubble-layout";
import { useChatDisplayPreferences } from "./chat-display-preferences";
import { ConnectedMessageContent } from "./connected-message-content";
import { conversationTurnId, isConversationTurn } from "./conversation-scene";
import { FailedMessageActions, UserDeliveryStatus, visibleChatDeliveryLabel } from "./conversation-scene";
import { canEditMemberEffort, MemberEffortMenu, useChatEfforts } from "./effort-menu";
import { formatReadSummaryLabel, resolveLiveWaitStatus, resolveToolActionLabel, resolveToolActionStatusLabel } from "./live-status";
import { MessageReply } from "./message-actions";
import { MessageMotion, messageMotionKey, responseMotionScopes, StreamingMessage, useReducedContentMotion } from "./message-motion";
import { ReplyCatAvatar } from "./reply-cat-avatar";
import { submissionKey, type ChatViewItem, type PendingSubmissionBackup } from "./reliable-outbox";
import { useReplyMotion, type ReplyReveal } from "./reply-motion";
import { recoveryTarget, ReplySourceAction, type RetryOf, UnconfirmedReply } from "./reply-status";
import { SenderAvatar } from "./sender-avatar";
import { sameSpeechSegment } from "./speech-segments";
import { KuloThinkingIndicator } from "./thinking-indicator";
import { VoiceCallSummaryCard } from "./voice-call-summary";
import {
  sameWorkspaceReply, singleWorkspaceReply, workspaceReplySource, workspaceRows, workspaceSourceId, workspaceSources, WorkspaceTurnButton,
  WorkspaceTurnStatus, type WorkspaceControl,
} from "./workspace-live";
import "./chat-bubbles.css";
import "./chat-ui.css";

export {
  consolidateVoiceCallSummaries, formatVoiceCallSummaryDuration, formatVoiceCallSummaryHeadline,
  isEmptyVoiceCallSummary,
  VOICE_CALL_MERGE_GAP_MS, VoiceCallSummaryCard, type VoiceCallSummaryCardProps, type VoiceMergedDisplayItem,
} from "./voice-call-summary";

const hasContent = (item: ChatDisplayItem) => Boolean(item.text.trim() || item.parts?.length || item.attachments?.length);
const mergeBy = <T,>(a: T[] | undefined, b: T[] | undefined, key: (item: T) => string): T[] | undefined =>
  !a && !b ? undefined : [...new Map([...(a ?? []), ...(b ?? [])].map((i) => [key(i), i])).values()];

export function mergeResponseMessages<T extends ChatDisplayItem>(items: readonly T[]) {
  const merged: (T & { mergedMessageIds?: readonly number[] })[] = [];
  const delivered = new Set<number>();
  for (const item of items) {
    if (item.role === "dispatch") continue;
    if (item.speech) {
      if (delivered.has(item.id)) continue;
      delivered.add(item.id);
    }
    const prev = merged.at(-1);
    if (item.role !== "assistant" || item.responseId === undefined || prev?.role !== "assistant" ||
      prev.responseId !== item.responseId || prev.workspaceTurnId !== item.workspaceTurnId ||
      prev.workspaceSourceMessageId !== item.workspaceSourceMessageId ||
      !sameResponseAuthor(prev.author, item.author) || !sameSpeechSegment(prev.speech, item.speech)) {
      merged.push(item);
      continue;
    }
    const prevParts = getMessageParts(prev);
    const ids = new Set(prevParts.map((p) => p.partId));
    merged[merged.length - 1] = {
      ...(hasContent(prev) || !hasContent(item) ? prev : item),
      mergedMessageIds: [...(prev.mergedMessageIds ?? [prev.id]), item.id],
      text: [prev.text, item.text].filter(Boolean).join("\n\n"),
      parts: [...prevParts, ...getMessageParts(item).map((p) => (ids.has(p.partId) ? { ...p, partId: `${item.id}:${p.partId}` } : p))],
      attachments: mergeBy(prev.attachments, item.attachments, (a) => a.id),
      thinking: [prev.thinking, item.thinking].filter(Boolean).join("\n\n") || undefined,
      toolCalls: mergeBy(prev.toolCalls, item.toolCalls, (c) => c.id),
      sources: mergeBy(prev.sources, item.sources, (s) => s.url),
      searchSuggestions: mergeBy(prev.searchSuggestions, item.searchSuggestions, (s) => s),
    };
  }
  return merged;
}

export const liveResponseMessageId = (items: readonly ChatDisplayItem[], live: LiveStreamState): number | undefined => {
  const last = items.at(-1);
  return live.busy && live.responseId !== undefined && last?.role === "assistant" && last.responseId === live.responseId
    && sameResponseAuthor(last.author, live.author) && sameSpeechSegment(last.speech, live.speech) && hasContent(last) ? last.id : undefined;
};

export type ChatToolCallItem = NonNullable<ChatDisplayItem["toolCalls"]>[number];
export type ChatToolStepSegment = { kind: "read_group"; id: string; steps: ChatToolCallItem[] } | { kind: "step"; id: string; step: ChatToolCallItem };

export const effectiveToolStepStatus = (step: ChatToolCallItem, activeToolIds?: ReadonlySet<string>): ToolActionStatus =>
  activeToolIds?.has(step.id) ? "running" : step.actionMeta ? step.actionMeta.status : step.result?.isError ? "error" : "ok";
export const isFoldableReadStep = (step: ChatToolCallItem, activeToolIds?: ReadonlySet<string>): boolean =>
  !activeToolIds?.has(step.id) && step.actionMeta?.category === "read" && step.actionMeta.status === "ok";

export function groupChatToolSteps(
  toolCalls: readonly ChatToolCallItem[], { activeToolIds, liveBusy = false }: { activeToolIds?: ReadonlySet<string>; liveBusy?: boolean } = {},
): ChatToolStepSegment[] {
  const segments: ChatToolStepSegment[] = [];
  const inFlight = (s: ChatToolCallItem) => liveBusy && s.actionMeta?.category === "read" && effectiveToolStepStatus(s, activeToolIds) === "running";
  for (let i = 0; i < toolCalls.length; ) {
    const span: ChatToolCallItem[] = [];
    let hasRunning = false;
    while (i < toolCalls.length) {
      const c = toolCalls[i]!;
      const running = inFlight(c);
      if (!isFoldableReadStep(c, activeToolIds) && !running) break;
      span.push(c);
      hasRunning ||= running;
      i++;
    }
    if (!span.length) {
      const step = toolCalls[i++]!;
      segments.push({ kind: "step", id: step.id, step });
    } else if (hasRunning || span.length < 2) {
      for (const step of span) segments.push({ kind: "step", id: step.id, step });
    } else segments.push({ kind: "read_group", id: `read-group:${span[0]!.id}`, steps: span });
  }
  return segments;
}

export function summarizeReadGroupTargets(steps: readonly ChatToolCallItem[]): string | undefined {
  const unique = [...new Set(steps.map((s) => s.actionMeta?.targetLabel?.trim()).filter(Boolean))].slice(0, 2);
  return unique.length ? unique.join(" · ") : undefined;
}

function ToolStepItem({ step, activeToolIds, language, as: Tag }: { step: ChatToolCallItem; activeToolIds?: ReadonlySet<string>; language: KuloLanguage; as: "div" | "li" }) {
  const status = effectiveToolStepStatus(step, activeToolIds);
  const label = resolveToolActionLabel({ name: step.name, actionMeta: step.actionMeta, running: status === "running", language });
  const statusLabel = resolveToolActionStatusLabel(status, language);
  const target = step.actionMeta?.targetLabel ?? (!step.actionMeta && label !== step.name ? step.name : undefined);
  return (
    <Tag className={Tag === "div" ? "kulo-tool-step-row" : "kulo-tool-step-detail-item"} data-call-id={step.id} data-category={step.actionMeta?.category ?? "other"} data-status={status}>
      <div className="kulo-tool-step-main">
        <div className="kulo-tool-step-line">
          <span className="kulo-tool-step-label">{label}</span>
          {target && <span className="kulo-tool-step-target" title={target}>{target}</span>}
          {status === "running" && <Spinner size="sm" aria-label={statusLabel ?? (language === "en" ? "Running" : "执行中")} />}
          {(status === "awaiting_confirm" || status === "error") && statusLabel && <Chip size="sm" variant="soft" color={status === "error" ? "danger" : "warning"}>{statusLabel}</Chip>}
        </div>
        {status === "error" && step.actionMeta?.errorBrief && <p className="kulo-tool-step-error" role="status">{step.actionMeta.errorBrief}</p>}
      </div>
    </Tag>
  );
}

export function ChatToolStepList({ toolCalls, activeToolIds, liveBusy = false, language: langOverride, defaultExpandedGroupIds }: {
  toolCalls: readonly ChatToolCallItem[]; activeToolIds?: ReadonlySet<string>; liveBusy?: boolean;
  language?: KuloLanguage; defaultExpandedGroupIds?: readonly string[];
}) {
  const language = langOverride ?? useI18n().language;
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(defaultExpandedGroupIds ?? []));
  if (!toolCalls.length) return null;
  const setOpen = (id: string, open: boolean) => setExpanded((cur) => {
    if (open === cur.has(id)) return cur;
    const next = new Set(cur);
    next[open ? "add" : "delete"](id);
    return next;
  });
  return (
    <div className="kulo-tool-steps" aria-label={language === "en" ? "Execution steps" : "执行步骤"}>
      {groupChatToolSteps(toolCalls, { activeToolIds, liveBusy }).map((seg) => {
        if (seg.kind === "step") return <ToolStepItem key={seg.id} step={seg.step} activeToolIds={activeToolIds} language={language} as="div" />;
        const preview = summarizeReadGroupTargets(seg.steps);
        return (
          <Disclosure key={seg.id} isExpanded={expanded.has(seg.id)} onExpandedChange={(open) => setOpen(seg.id, open)} className="kulo-tool-step-group">
            <Disclosure.Heading level={4} className="kulo-tool-step-heading">
              <Disclosure.Trigger className="kulo-tool-step-trigger">
                <span className="kulo-tool-step-summary-label">{formatReadSummaryLabel(seg.steps.length, language)}</span>
                {preview && <span className="kulo-tool-step-preview" aria-hidden="true">{preview}</span>}
                <Disclosure.Indicator className="kulo-tool-step-indicator" />
              </Disclosure.Trigger>
            </Disclosure.Heading>
            <Disclosure.Content className="kulo-tool-step-content">
              <Disclosure.Body className="kulo-tool-step-body">
                <ol className="kulo-tool-step-detail-list">
                  {seg.steps.map((step) => <ToolStepItem key={step.id} step={step} activeToolIds={activeToolIds} language={language} as="li" />)}
                </ol>
              </Disclosure.Body>
            </Disclosure.Content>
          </Disclosure>
        );
      })}
    </div>
  );
}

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

export function KuloLiveWaitRow({ live, topicKey, showProcess, bubbleMode = false, waitRef, bubbleSender }: {
  waitRef?: RefObject<HTMLDivElement | null>; bubbleSender?: ReactNode;
  live: LiveStreamState; topicKey: string; showProcess: boolean; bubbleMode?: boolean;
}) {
  const { language } = useI18n();
  const hasAction = Boolean(live.retrying || live.activeTools.length);
  const showTimer = !bubbleMode && live.busy && !live.streamingText && !hasAction && !live.streamingThinking?.trim();
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (!showTimer) return setElapsed(0);
    const t0 = Date.now();
    const id = setInterval(() => setElapsed(Math.floor((Date.now() - t0) / 1000)), 1000);
    return () => clearInterval(id);
  }, [showTimer, topicKey]);
  const showStatus = hasAction ? !!live.retrying || showProcess : !bubbleMode;
  const st = showStatus ? resolveLiveWaitStatus(live, { elapsedSeconds: elapsed, showProcess, language }) : null;
  if (bubbleMode) {
    const label = st?.label?.replace(/…$/, "");
    return (
      <div ref={waitRef} className="kulo-assistant-bubble kulo-live-wait-pill">
        {bubbleSender}
        <div className="kulo-live-wait-status">
          {label && <span role="status" aria-live="polite" className="truncate">{label}</span>}
          <KuloThinkingIndicator decorative={Boolean(label)} />
        </div>
      </div>
    );
  }
  return (
    <div ref={waitRef} className="flex items-center gap-2.5 py-2 text-xs text-muted">
      <KuloThinkingIndicator decorative={Boolean(st?.label)} />
      {st?.label && (
        <span className="inline-flex min-w-0 items-baseline truncate">
          <span role="status" aria-live="polite" className="truncate">{st.label}</span>
          {st.elapsedSuffix && <span aria-hidden="true" className="shrink-0 tabular-nums">{st.elapsedSuffix}</span>}
        </span>
      )}
    </div>
  );
}

interface RowSharedProps {
  readOnly?: boolean;
  activeTopicId: string; agentName: string; connected: boolean; deliveryScope?: string; showProcess: boolean; outboxReady: boolean;
  onPreviewImage: (image: PreviewableImage) => void; onReply: (reply: ChatReplyReference) => void;
  onSideQuestion: (input: { quoteSnippet: string; sourceMessageId?: number }) => void; onNavigateReply: (messageId: number) => void;
  onRetrySubmission: (target: PendingSubmissionBackup) => void | Promise<unknown>; onEditSubmission: (target: PendingSubmissionBackup) => void;
  onDeleteSubmission?: (target: PendingSubmissionBackup) => Promise<void>;
  onResumePaused: () => void; onAdjustCard: (card: UiCardSnapshot, values: UiValues) => void;
}
export interface ConversationMessageRowProps extends RowSharedProps {
  onResumeReply?: () => void;
  item: ChatViewItem; motionKey: string; animateEntry: boolean; reveal?: ReplyReveal; deliveryStatus?: string;
  backup?: PendingSubmissionBackup; editing: boolean; isLastPaused: boolean;
  resumingPaused: boolean; liveBusy: boolean; isLiveTurn: boolean; activeToolIds?: ReadonlySet<string>; trailingContent?: ReactNode;
  bubbleMode?: boolean; group?: boolean; continued?: boolean; hasNextSame?: boolean;
  agentAvatar?: CatAppearance; agentAnimated?: boolean; userAvatar?: UserAvatarValue; userName?: string;
  avatarFollow?: RefCallback<HTMLDivElement>; avatarFrom?: "thinking" | "speaking";
}

export const isVisibleMessageRow = (item: ChatViewItem, showProcess: boolean): boolean => {
  if (isSkipped(item.role)) return false;
  if (item.role === "user") return isConversationTurn(item);
  if (item.role === "system_note") return true;
  return Boolean(item.text || item.parts?.length || item.attachments?.length || (showProcess && (item.thinking || item.toolCalls?.length)));
};

function AssistantRow({ children, author, fallback, name, continued, hasNextSame, group, readOnly, avatarFollow }: {
  avatarFollow?: RefCallback<HTMLDivElement>;
  children: ReactNode; author?: ChatDisplayItem["author"]; fallback: ReactNode;
  name: string; continued?: boolean; hasNextSame?: boolean; group?: boolean; readOnly?: boolean;
}) {
  const by = author?.name || name;
  const efforts = useChatEfforts();
  const editable = group && !readOnly && efforts.group && author && canEditMemberEffort(efforts.members.find(m => m.id === author.id));
  const avatar = author && (author.avatar || author.id !== "kulo")
    ? <WorkspaceAvatar agentId={author.id} avatar={author.avatar} name={by} size={40} /> : fallback;
  return (
    <div ref={hasNextSame ? undefined : avatarFollow} className="kulo-chat-row" data-role="assistant" data-bubble="true" data-continued={continued || undefined} data-has-next-same={hasNextSame || undefined}>
      {editable && !hasNextSame
        ? <MemberEffortMenu agentId={author.id} className="kulo-chat-row-avatar kulo-chat-member-avatar">{avatar}</MemberEffortMenu>
        : <SenderAvatar name={by} spacer={hasNextSame}>{avatar}</SenderAvatar>}
      <div className="kulo-chat-row-body">{children}</div>
    </div>
  );
}

function WorkspaceStream({ turn, source, quote, control, animate, shared }: {
  turn: WorkspaceLiveTurn; source?: ChatDisplayItem; quote: boolean; control?: WorkspaceControl; animate: boolean; shared: RowSharedProps;
}) {
  const cat = useCatPreferences();
  const sender = <GroupSender author={turn.author} name={shared.agentName} readOnly={shared.readOnly} />;
  const original = quote ? workspaceReplySource(source) : undefined;
  const reduced = useReducedContentMotion();
  const { waitRef, streamReveal, avatar } = useReplyMotion(turn.workspaceTurnId, undefined, turn, { followAvatar: !reduced });
  if (!shared.connected && !turn.streamingText) {
    return <div data-workspace-turn={turn.workspaceTurnId}><UnconfirmedReply name={turn.author.name} /></div>;
  }
  return (
    <div data-role="assistant" data-workspace-turn={turn.workspaceTurnId} className="kulo-message-target">
      <AssistantRow author={turn.author} name={shared.agentName} group readOnly={shared.readOnly}
        avatarFollow={avatar?.follow}
        fallback={<ReplyCatAvatar appearance={cat.appearance} animated={cat.animated && !reduced}
          state={!shared.connected ? "offline" : turn.streamingText ? "speaking" : "thinking"} />}>
        {original && <MessageReply reply={original} onNavigateReply={shared.onNavigateReply} />}
        <div className="flex min-w-0 max-w-full items-end gap-1">
          <MessageMotion as="article" className="min-w-0 max-w-full" scopeKey={turn.streamingText ? "reply" : "waiting"}
            reveal={shared.connected ? streamReveal : undefined} animateEntry={shared.connected && animate}>
            {turn.streamingText
              ? <StreamingMessage text={turn.streamingText} bubbleMode bubbleSender={sender} onPreviewImage={shared.onPreviewImage} />
              : <KuloLiveWaitRow live={turn} topicKey={turn.workspaceTurnId} showProcess={shared.showProcess} bubbleMode waitRef={waitRef} bubbleSender={sender} />}
          </MessageMotion>
          {shared.connected && <WorkspaceTurnButton turn={turn} source={source} control={control} connected />}
        </div>
        {!shared.connected && <UnconfirmedReply />}
      </AssistantRow>
    </div>
  );
}

export const ConversationMessageRow = memo(function ConversationMessageRow(p: ConversationMessageRowProps) {
  const { t } = useI18n();
  const { item, activeTopicId: tid, showProcess: proc, motionKey, animateEntry, isLiveTurn, bubbleMode = false, continued = false, hasNextSame = false } = p;
  const contentProps = {
    item, hasNextSame, connected: p.connected, readOnly: p.readOnly, conversationKey: tid, deliveryScope: p.deliveryScope, bubbleMode,
    onPreviewImage: p.onPreviewImage, onReply: p.onReply, onSideQuestion: p.onSideQuestion, onNavigateReply: p.onNavigateReply,
  };
  if (item.role === "user") {
    if (!isConversationTurn(item)) return null;
    const name = p.userName || t("我", "Me");
    const failed = item.clientSubmission?.state === "failed";
    const failure = failed && p.deliveryStatus && (
      <FailedMessageActions key={`${p.backup?.outboxScope}:${p.backup?.localSequence}`} item={item} status={p.deliveryStatus} backup={p.readOnly ? undefined : p.backup}
        outboxReady={p.outboxReady} editing={p.editing} onRetry={p.onRetrySubmission} onEdit={p.onEditSubmission} onDelete={p.onDeleteSubmission} />
    );
    const body = (
      <MessageMotion className="w-full" scopeKey={motionKey} animateEntry={animateEntry}>
        <ConnectedMessageContent {...contentProps} workspaceGroup={p.group} bubbleName={name} deliveryFailure={failure} />
      </MessageMotion>
    );
    const delivery = !failed && p.deliveryStatus && (
      <UserDeliveryStatus item={item} status={p.deliveryStatus} outboxReady={p.outboxReady} isLastPaused={!p.readOnly && p.isLastPaused}
        resumingPaused={p.resumingPaused} liveBusy={p.liveBusy} onResumePaused={p.onResumePaused} />
    );
    return (
      <div
        id={conversationTurnId(tid, item.id)} data-message-id={item.id} data-role="user" tabIndex={-1}
        data-continued={bubbleMode && continued ? "true" : undefined}
        data-request-id={item.requestId} data-delivery={item.clientSubmission?.state ?? item.delivery}
        className="kulo-message-target flex flex-col items-end gap-1.5"
      >
        {bubbleMode ? (
          <div className="kulo-chat-row" data-role="user" data-bubble="true" data-continued={continued || undefined} data-has-next-same={hasNextSame || undefined}>
            <div className="kulo-chat-row-body">{body}</div>
            <SenderAvatar name={name} spacer={hasNextSame}><UserAvatar avatar={p.userAvatar} size={40} /></SenderAvatar>
          </div>
        ) : body}
        {delivery && bubbleMode ? <div className="kulo-bubble-delivery">{delivery}</div> : delivery}
        {p.trailingContent && <div className="kulo-bubble-delivery flex max-w-full flex-col items-end">{p.trailingContent}</div>}
      </div>
    );
  }
  if (isSkipped(item.role)) return null;
  if (item.role === "system_note") {
    return item.voiceSummary
      ? (
        <div data-message-id={item.id} tabIndex={-1} className="kulo-message-target w-full">
          <VoiceCallSummaryCard summary={item.voiceSummary} createdAt={item.createdAt} />
        </div>
      )
      : (
        <div className="max-w-full self-center break-words rounded-2xl bg-surface-secondary px-3 py-1 text-center text-xs text-muted">
          {localizeSystemNoteText(item.text, t)}
          <ReplySourceAction notice={item} sourceMessageId={item.meta?.sourceMessageId} onNavigateReply={p.onNavigateReply} onResume={p.onResumeReply} />
        </div>
      );
  }
  if (!(item.text || item.parts?.length || item.attachments?.length || (proc && (item.thinking || item.toolCalls?.length)))) return null;
  const article = (
    <MessageMotion as="article" reveal={p.reveal} scopeKey={motionKey} animateEntry={animateEntry} className="flex w-full min-w-0 flex-col gap-2.5">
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
      <ConnectedMessageContent {...contentProps} trailingContent={p.trailingContent} onAdjust={p.onAdjustCard}
        bubbleName={item.author?.name || p.agentName}
        bubbleSender={p.group && !continued && <GroupSender author={item.author} name={p.agentName} readOnly={p.readOnly} />} />
    </MessageMotion>
  );
  return (
    <div
      data-message-id={item.id} data-role="assistant" tabIndex={-1}
      data-continued={bubbleMode && continued ? "true" : undefined}
      className="kulo-message-target"
    >
      {bubbleMode ? (
        <AssistantRow author={item.author} name={p.agentName} continued={continued} hasNextSame={hasNextSame} group={p.group} readOnly={p.readOnly}
          avatarFollow={p.avatarFollow}
          fallback={<ReplyCatAvatar appearance={p.agentAvatar ?? "auto"} animated={Boolean(p.agentAnimated)}
            from={p.avatarFrom} state={isLiveTurn ? "speaking" : "idle"} />}>
          {article}
        </AssistantRow>
      ) : article}
    </div>
  );
});

export interface ConversationMessageListProps extends RowSharedProps {
  onResumeReply?: (target: RetryOf) => void;
  visibleFailureNoticeId?: number;
  onWorkspaceControl?: WorkspaceControl;
  updates?: readonly { at: number; node: ReactNode }[];
  topic?: TopicSummary;
  responseMessages: readonly ChatViewItem[]; pendingMessages: readonly ChatViewItem[]; pendingSubmissions: readonly PendingSubmissionBackup[];
  viewingHistory: boolean; live: LiveStreamState; deliveryStatusNow: number; lastPausedMessageId?: number; resumingQueuedTopic?: string;
  animateMessageEntry: (item: ChatViewItem) => boolean; animateLiveEntry: boolean; isEditingSubmission: (backup: PendingSubmissionBackup) => boolean;
}

export function ConversationMessageList(p: ConversationMessageListProps) {
  const { topic, updates: extra, responseMessages, pendingMessages, pendingSubmissions, viewingHistory, live, deliveryStatusNow, lastPausedMessageId, resumingQueuedTopic, animateMessageEntry, animateLiveEntry, isEditingSubmission, onWorkspaceControl, onResumeReply, visibleFailureNoticeId, ...shared } = p;
  const { activeTopicId: tid, showProcess: proc } = shared;
  const updates = !viewingHistory && extra?.length ? extra : undefined;
  const { chatStyle } = useChatDisplayPreferences();
  const cat = useCatPreferences();
  const userProfile = useUserProfilePreferences();
  const group = topic?.collaboration?.kind === "topic" || topic?.collaboration?.kind === "item";
  const bubbleMode = group || chatStyle === "bubble";
  const last = responseMessages.at(-1);
  const turns = group && !viewingHistory ? live.workspaceTurns : undefined;
  const control = !shared.readOnly && !topic?.archived ? onWorkspaceControl : undefined;
  const sources = useMemo(() => workspaceSources(responseMessages), [responseMessages]);
  const workspace = useMemo(() => turns && workspaceRows(responseMessages, turns, sources.users), [turns, sources, responseMessages]);
  const active = !turns && !viewingHistory && live.busy && !live.voiceDelegation;
  const echo = active && live.streamingText && last?.role === "system_note"
    ? responseMessages.findLast(item => !isReplyFailureNotice(item)) : last;
  const reduced = useReducedContentMotion();
  const motion = useReplyMotion(tid, last, active ? live : undefined, { echo, followAvatar: bubbleMode && !reduced });
  const unconfirmed = !shared.connected && Boolean(motion.visible);
  const showLiveReply = Boolean(motion.visible && (shared.connected || live.streamingText));
  const liveId = showLiveReply ? liveResponseMessageId(responseMessages, live) : undefined;
  const hasStandaloneLive = showLiveReply && liveId === undefined;
  const toolIds = useMemo(() => new Set(live.activeTools.map((x) => x.callId)), [live.activeTools]);
  const scopes = useMemo(() => responseMotionScopes(responseMessages, pendingMessages, live),
    [responseMessages, pendingMessages, live.responseId, live.workspaceTurnId, live.speech, live.author?.id, live.author?.thinkingLevelOverride, live.author?.thinkingLevelLabel]);
  const pendingMap = useMemo(() => new Map(pendingSubmissions.map((s) => [submissionKey(s), s])), [pendingSubmissions]);

  const liveSince = useMemo(() => hasStandaloneLive ? Date.now() : undefined,
    [tid, hasStandaloneLive, live.workspaceTurnId, live.author?.id]);
  const groupMeta = useMemo(() => {
    const visible = responseMessages.filter((item) => isVisibleMessageRow(item, proc));
    const pending = pendingMessages.filter((item) => isVisibleMessageRow(item, proc));
    const speakers: (BubbleSpeaker | null)[] = [];
    const positions = new Map<ChatViewItem, number>();
    let updateIndex = 0;
    for (const item of visible) {
      while (updates && updateIndex < updates.length && item.createdAt !== undefined && updates[updateIndex]!.at < item.createdAt) {
        speakers.push(null);
        updateIndex++;
      }
      positions.set(item, speakers.push(item) - 1);
    }
    if (updates && updateIndex < updates.length) speakers.push(null);
    const liveIndex = speakers.length;
    if (hasStandaloneLive) speakers.push({ role: "assistant", author: live.author, createdAt: liveSince });
    for (const item of pending) positions.set(item, speakers.push(item) - 1);
    const flags = resolveChatGroupFlags(speakers);
    const byItem = new Map<ChatViewItem, ChatGroupFlags>();
    for (const [item, i] of positions) byItem.set(item, flags[i]!);
    const liveFlags = hasStandaloneLive ? flags[liveIndex]! : { continued: false, hasNextSame: false };
    return { byItem, liveFlags };
  }, [responseMessages, pendingMessages, proc, hasStandaloneLive, liveSince, live.author, updates]);

  const liveSender = group && hasStandaloneLive && !groupMeta.liveFlags.continued &&
    <GroupSender author={live.author} name={shared.agentName} readOnly={shared.readOnly} />;
  const liveInner = showLiveReply ? (
    <MessageMotion key={live.speech ? scopes.live : tid} as={liveId === undefined ? "article" : "div"} className="flex w-full min-w-0 flex-col gap-2"
      scopeKey={live.streamingText ? "reply" : "waiting"} reveal={shared.connected ? motion.streamReveal : undefined}
      animateEntry={shared.connected && animateLiveEntry && liveId === undefined}>
      {live.streamingText
        ? <StreamingMessage text={live.streamingText} bubbleMode={bubbleMode} bubbleSender={liveSender} onPreviewImage={shared.onPreviewImage} />
        : <KuloLiveWaitRow live={live} topicKey={tid} showProcess={proc} bubbleMode={bubbleMode} waitRef={motion.waitRef} bubbleSender={liveSender} />}
    </MessageMotion>
  ) : null;

  const standaloneLiveNode = hasStandaloneLive && liveInner ? (
    bubbleMode ? (
      <div
        key={`live-wrap:${tid}:${live.author?.id ?? ""}`}
        data-role="assistant"
        data-continued={groupMeta.liveFlags.continued || undefined}
        className="kulo-message-target"
      >
        <AssistantRow author={live.author} name={shared.agentName} {...groupMeta.liveFlags} group={group} readOnly={shared.readOnly}
          avatarFollow={motion.avatar?.follow}
          fallback={<ReplyCatAvatar appearance={cat.appearance} animated={cat.animated && !reduced}
            state={!shared.connected ? "offline" : live.streamingText ? "speaking" : "thinking"} />}>
          {liveInner}
        </AssistantRow>
      </div>
    ) : liveInner
  ) : null;

  const sourceOf = (turn: WorkspaceLiveTurn) => {
    const id = workspaceSourceId(turn);
    return id ? sources.users.get(id) : undefined;
  };
  const status = (turn: WorkspaceLiveTurn) => <WorkspaceTurnStatus key={turn.workspaceTurnId} turn={turn}
    connected={shared.connected} control={control} source={sourceOf(turn)} onNavigateReply={shared.onNavigateReply} />;
  const resume = !group && !shared.readOnly && !topic?.archived && shared.connected && !live.busy ? onResumeReply : undefined;
  let lastDay: string | undefined;
  const renderRow = (item: ChatViewItem) => {
    if (isSkipped(item.role)) return null;
    const user = item.role === "user";
    const sys = item.role === "system_note";
    if (sys && !shared.readOnly && item.id === visibleFailureNoticeId) return null;
    const retry = sys && resume && recoveryTarget(item, sources.users);
    const asst = !user && !sys;
    const rowKey = sys ? item.id : user ? messageMotionKey(item) : (scopes.messages.get(item.id) ?? messageMotionKey(item));
    const backup = user && item.clientSubmission ? pendingMap.get(item.clientSubmission.key) : undefined;
    const paused = user && item.id === lastPausedMessageId;
    const member = shared.connected && asst && proc && item.toolCalls?.length ? workspace?.streams.find(turn => sameWorkspaceReply(item, turn)) : undefined;
    const isLive = Boolean(member || (shared.connected && asst && proc && item.toolCalls?.length && showLiveReply && sameResponseAuthor(item.author, live.author) && sameSpeechSegment(item.speech, live.speech)
      && (item.id === liveId || (live.responseId !== undefined && item.responseId === live.responseId) || item.toolCalls.some((tc) => toolIds.has(tc.id)))));
    const g = groupMeta.byItem.get(item);
    const finishedAvatar = item === last ? motion.finishedAvatar : undefined;
    const day = bubbleMode && g ? conversationDay(item.createdAt) : undefined;
    const showDay = day && day !== lastDay && (group || lastDay || day !== conversationDay(deliveryStatusNow));
    if (day) lastDay = day;
    return (
      <Fragment key={rowKey}>
        {showDay && <div className="kulo-chat-day">{day}</div>}
        <ConversationMessageRow
          {...shared} item={sources.quoted.get(item.id) ?? item} motionKey={String(rowKey)}
          onResumeReply={resume && retry ? () => resume(retry) : undefined}
          reveal={item === last ? motion.finalReveal : undefined}
          animateEntry={!(item === last && motion.committed) && animateMessageEntry(item)}
          deliveryStatus={user ? visibleChatDeliveryLabel(item, shared.connected, deliveryStatusNow) : undefined}
          backup={backup} editing={Boolean(backup && isEditingSubmission(backup))} isLastPaused={paused}
          resumingPaused={paused && resumingQueuedTopic === tid} liveBusy={paused && live.busy}
          isLiveTurn={isLive} activeToolIds={member ? new Set(member.activeTools.map(tool => tool.callId)) : isLive ? toolIds : undefined}
          trailingContent={user ? workspace?.bySource.get(item.id)?.map(status) : asst && item.id === liveId ? liveInner : undefined}
          bubbleMode={bubbleMode} group={group} continued={g?.continued} hasNextSame={g?.hasNextSame}
          avatarFollow={item.id === liveId ? motion.avatar?.follow : finishedAvatar?.motion.finish}
          avatarFrom={isLive ? undefined : finishedAvatar?.from}
          agentAvatar={cat.appearance} agentAnimated={cat.animated && !reduced}
          userAvatar={userProfile.userAvatar} userName={userProfile.userName}
        />
      </Fragment>
    );
  };
  // React scopes keys to a sibling list. Keep queued and committed user
  // rows in one list so promotion preserves the DOM node and keyboard focus.
  const rows: ReactNode[] = [];
  let index = 0;
  for (const item of responseMessages) {
    while (updates && index < updates.length && item.createdAt !== undefined && updates[index]!.at < (item.createdAt ?? 0)) rows.push(updates[index++]!.node);
    rows.push(renderRow(item));
  }
  while (updates && index < updates.length) rows.push(updates[index++]!.node);
  if (workspace) {
    rows.push(...workspace.unplaced.map(status));
    for (const turn of workspace.streams) rows.push(
      <WorkspaceStream key={turn.workspaceTurnId} turn={turn} source={sourceOf(turn)}
        quote={turn.sourceMessageId !== sources.latest} control={singleWorkspaceReply(live) ? undefined : control}
        animate={animateLiveEntry} shared={shared} />
    );
  }
  rows.push(standaloneLiveNode, unconfirmed && <UnconfirmedReply key="unconfirmed" />, ...pendingMessages.map(renderRow));
  return <>{rows}</>;
}
