import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@heroui/react";
import * as P from "@kulo/protocol";
import { StatusAlert } from "../../components/ui-primitives";
import { UserAvatar } from "../../components/user-avatar";
import { useUserProfilePreferences, type UserAvatarValue } from "../../components/user-profile-preferences";
import { errMsg, kuloRest, resolveAssetUrl } from "../../kulo-api";
import { composerPlaceholder, KuloComposer, useTopicAttachments, type DraftAttachment, type PreviewableImage } from "../../kulo-composer";
import { KuloIcon } from "../../kulo-icon";
import { useI18n } from "../../kulo-i18n";
import { KuloMarkdown } from "../../kulo-markdown";
import { BubbleTime } from "../chat/bubble-meta";
import { resolveChatGroupFlags, splitBubbleMarkdownSegments } from "../chat/chat-bubble-layout";
import { useChatDisplayPreferences } from "../chat/chat-display-preferences";
import { ConversationScene } from "../chat/conversation-scene";
import { useConversationFocus } from "../chat/use-conversation-focus";
import { formatMessageTime, MessageActionTarget } from "../chat/message-actions";
import { SenderAvatar } from "../chat/sender-avatar";
import { PersonalBotAvatar } from "./personal-bot-avatar";
import {
  isPersonalBotReceiveOnly,
  MUSE_SDK_ACCEPT,
  personalBotDisplayName,
  personalBotPendingHint,
  validateMuseSdkFile,
} from "./personal-bot-catalog";
import {
  PersonalBotFailedActions,
  PersonalBotPendingClock,
  PersonalBotWorkingRow,
  resolveTrailingWorkingStatus,
  shouldShowPersonalBotClock,
  usePersonalBotQuietClock,
  type DisplayPersonalBotMessage,
} from "./personal-bot-delivery";
import "../chat/chat-bubbles.css";
import "../chat/chat-content.css";
import "../chat/chat-ui.css";
import "./personal-bots.css";

const EMPTY_ATTACHMENTS: readonly DraftAttachment[] = [];
const noopFiles = () => {};
const noopRemove = () => {};
const noopRecommend = () => {};

function mergeServerMessages(
  prev: readonly P.PersonalBotMessageRecord[],
  incoming: P.PersonalBotMessageRecord,
): P.PersonalBotMessageRecord[] {
  // A push refresh can arrive before the original POST response, including a
  // newer delivery status and replies to this exact message.
  const idx = prev.findIndex((m) => m.id === incoming.id);
  if (idx >= 0) {
    if (prev[idx]!.updatedAt >= incoming.updatedAt) return [...prev];
    const next = [...prev];
    next[idx] = incoming;
    return next;
  }
  return [...prev, incoming].sort((a, b) => a.createdAt - b.createdAt);
}

function PersonalBotMessageRow({
  msg,
  bot,
  botName,
  connected,
  bubbleMode,
  continued,
  hasNextSame,
  deliveryNow,
  userAvatar,
  userName,
  onRetryMessage,
  onOpenSettings,
  onPreviewImage,
  onHandOffToKulo,
}: {
  msg: DisplayPersonalBotMessage;
  bot: P.PersonalBridgeAccountView;
  botName: string;
  connected: boolean;
  bubbleMode: boolean;
  continued: boolean;
  hasNextSame: boolean;
  deliveryNow: number;
  userAvatar: UserAvatarValue;
  userName: string;
  onRetryMessage: (messageId: string) => Promise<void>;
  onOpenSettings: () => void;
  onPreviewImage?: (image: PreviewableImage) => void;
  onHandOffToKulo: (prompt: string) => void;
}) {
  const { t } = useI18n();
  const ts = formatMessageTime(msg.createdAt);
  const clock = bubbleMode && !hasNextSame && ts && <BubbleTime label={ts.label} />;

  if (msg.direction === "system") {
    return (
      <div className="max-w-full self-center break-words rounded-2xl bg-surface-secondary px-3 py-1 text-center text-xs text-muted">
        {msg.text}
      </div>
    );
  }

  if (msg.direction === "user") {
    const name = userName || t("我", "Me");
    const showPendingClock = shouldShowPersonalBotClock(msg, bot, deliveryNow);
    const pendingHint = showPendingClock ? personalBotPendingHint(bot, botName, msg.optimistic) : "";
    const imageArtifacts = (msg.artifacts ?? []).filter((a) => a.url && (!a.mimeType || a.mimeType.startsWith("image/")));
    const hasTextBubble = Boolean(msg.text || (!imageArtifacts.length && clock));
    const failureControl = !msg.optimistic && msg.status === "failed" && (
      <PersonalBotFailedActions
        msg={msg}
        connected={connected}
        onRetry={onRetryMessage}
        onOpenSettings={onOpenSettings}
      />
    );
    const imageBlock = imageArtifacts.length > 0 && (
      <div className="kulo-personal-bot-user-images">
        {imageArtifacts.map((art, idx) => {
          const src = art.url!.startsWith("blob:") ? art.url! : resolveAssetUrl(art.url!);
          return (
            <button
              key={`${art.name}-${idx}`}
              type="button"
              className="kulo-personal-bot-user-image-btn"
              aria-label={t(`预览 ${art.name}`, `Preview ${art.name}`)}
              onClick={() => onPreviewImage?.({ src, name: art.name })}
            >
              <img src={src} alt={art.name} className="kulo-personal-bot-user-image" />
            </button>
          );
        })}
        {!hasTextBubble && showPendingClock && (
          <PersonalBotPendingClock label={pendingHint} imageOnly />
        )}
      </div>
    );
    const textBubble = hasTextBubble && (
      <div
        className="mc-user-message kulo-chat-user-text"
        data-has-micro-status={showPendingClock && Boolean(clock) ? "true" : undefined}
      >
        {msg.text}
        {clock}
        {showPendingClock && <PersonalBotPendingClock label={pendingHint} withTime={Boolean(clock)} />}
      </div>
    );
    const userContent = (
      <MessageActionTarget role="user" bubbleName={bubbleMode ? name : undefined} copyText={msg.text} timestamp={ts}>
        <div className="kulo-chat-content" data-role="user">
          {imageBlock && (hasTextBubble ? (
            <div className="kulo-chat-content-presence">{imageBlock}</div>
          ) : (
            <div className="kulo-chat-content-presence">
              {failureControl}
              {imageBlock}
            </div>
          ))}
          {textBubble && (
            <div className="kulo-chat-content-presence">
              {failureControl}
              {textBubble}
            </div>
          )}
        </div>
      </MessageActionTarget>
    );
    return (
      <div
        data-role="user"
        data-continued={bubbleMode && continued ? "true" : undefined}
        className="kulo-message-target flex flex-col items-end"
      >
        {bubbleMode ? (
          <div className="kulo-chat-row" data-role="user" data-bubble="true" data-continued={continued || undefined} data-has-next-same={hasNextSame || undefined}>
            <div className="kulo-chat-row-body">
              {userContent}
            </div>
            <SenderAvatar name={name} spacer={hasNextSame}><UserAvatar avatar={userAvatar} name={name} size={40} /></SenderAvatar>
          </div>
        ) : userContent}
      </div>
    );
  }

  const copyPayload = msg.title ? `${msg.title}\n\n${msg.text}` : msg.text;
  const segments = bubbleMode ? splitBubbleMarkdownSegments(msg.text) : null;
  // A title preceding a full-width block gets its own bubble.
  if (segments && msg.title && segments[0]?.kind !== "prose") segments.unshift({ kind: "prose", text: "" });
  const handoff = copyPayload && (
    <Button
      size="sm"
      variant="ghost"
      className="kulo-message-action"
      aria-label={t("转交 Kulo", "Send to Kulo")}
      onPress={() => onHandOffToKulo(
        t(
          `来自 ${botName}${msg.title ? `（${msg.title}）` : ""} 的内容，请帮我跟进处理：\n\n${msg.text}`,
          `From ${botName}${msg.title ? ` (${msg.title})` : ""} — please follow up:\n\n${msg.text}`,
        ),
      )}
    >
      {t("转交 Kulo", "Send to Kulo")}
    </Button>
  );
  const content = (
    <div className="kulo-chat-content" data-role="assistant">
      {segments ? (
        <div className="kulo-chat-bubble-stack">
          {segments.map((seg, idx) => {
            const title = idx === 0 ? msg.title : undefined;
            const last = idx === segments.length - 1;
            return (
              <MessageActionTarget key={idx} role="assistant" bubbleName={botName}
                copyText={[title, seg.text].filter(Boolean).join("\n\n")} timestamp={last ? ts : undefined} actions={last && handoff}>
                <div className={seg.kind === "prose" ? "kulo-assistant-bubble" : "kulo-chat-breakout"}>
                  {title && <h3 className={seg.text ? "kulo-section-title kulo-assistant-bubble-title" : "kulo-section-title m-0"}>{title}</h3>}
                  {seg.text && <KuloMarkdown text={seg.text} onPreviewImage={onPreviewImage} />}
                  {last && seg.kind === "prose" && !msg.artifacts?.length && !msg.actionUrl && clock}
                </div>
              </MessageActionTarget>
            );
          })}
        </div>
      ) : (
        <>
          {msg.title && <h3 className="kulo-section-title m-0">{msg.title}</h3>}
          <KuloMarkdown text={msg.text} onPreviewImage={onPreviewImage} />
        </>
      )}
      {msg.artifacts && msg.artifacts.length > 0 && (
        <div className="kulo-personal-bot-artifacts">
          {msg.artifacts.map((art, idx) => (
            art.url ? (
              <a
                key={`${art.name}-${idx}`}
                href={art.url}
                target="_blank"
                rel="noopener noreferrer"
                className="kulo-chat-prose-link text-xs"
              >
                {art.name}
              </a>
            ) : (
              <span key={`${art.name}-${idx}`} className="text-xs text-muted">{art.name}</span>
            )
          ))}
        </div>
      )}
      {msg.actionUrl && (
        <div>
          <Button
            size="sm"
            variant="secondary"
            onPress={() => window.open(msg.actionUrl, "_blank", "noopener,noreferrer")}
          >
            {t("去处理", "Open")}
          </Button>
        </div>
      )}
    </div>
  );
  const botArticle = (
    <article className="flex w-full min-w-0 flex-col gap-2.5">
      {segments?.length ? content : (
        <MessageActionTarget role="assistant" bubbleName={bubbleMode ? botName : undefined} copyText={copyPayload} timestamp={ts} actions={handoff}>
          {content}
        </MessageActionTarget>
      )}
    </article>
  );

  return (
    <div
      data-role="assistant"
      data-continued={bubbleMode && continued ? "true" : undefined}
      className="kulo-message-target"
    >
      {bubbleMode ? (
        <div className="kulo-chat-row" data-role="assistant" data-bubble="true" data-continued={continued || undefined} data-has-next-same={hasNextSame || undefined}>
          <SenderAvatar name={botName} spacer={hasNextSame}>
            <PersonalBotAvatar kind={bot.agentKind} name={botName} avatarUrl={bot.avatarUrl} size={40} />
          </SenderAvatar>
          <div className="kulo-chat-row-body">
            {botArticle}
          </div>
        </div>
      ) : botArticle}
    </div>
  );
}

export function PersonalBotChatView({
  bot,
  connected,
  viewingConversation = true,
  onMarkRead,
  onOpenSettings,
  onHandOffToKulo,
  onPreviewImage,
  initialMessages,
}: {
  bot: P.PersonalBridgeAccountView;
  connected: boolean;
  viewingConversation?: boolean;
  onMarkRead: (accountId: string, throughMessageId: string) => void;
  onOpenSettings: () => void;
  onHandOffToKulo: (prompt: string) => void;
  onPreviewImage?: (image: PreviewableImage) => void;
  initialMessages?: readonly P.PersonalBotMessageRecord[];
}) {
  const { t } = useI18n();
  const { chatStyle } = useChatDisplayPreferences();
  const userProfile = useUserProfilePreferences();
  const bubbleMode = chatStyle === "bubble";
  const [messages, setMessages] = useState<P.PersonalBotMessageRecord[]>(() => (initialMessages ? [...initialMessages] : []));
  const [pendingMessages, setPendingMessages] = useState<DisplayPersonalBotMessage[]>([]);
  const [loading, setLoading] = useState(() => initialMessages === undefined);
  const [error, setError] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [draftRevision, setDraftRevision] = useState(0);
  const [showToBottom, setShowToBottom] = useState(false);

  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const nearBottomRef = useRef(true);
  const loadSequence = useRef(0);
  const lastMarkedBotMsgIdRef = useRef<string | null>(null);
  const activeAccountRef = useRef(bot.accountId);
  activeAccountRef.current = bot.accountId;
  const focused = useConversationFocus();

  const name = personalBotDisplayName(bot);
  const receiveOnly = isPersonalBotReceiveOnly(bot);
  const museCanAttach = bot.agentKind === "muse" && Boolean(bot.hasMuseSdk);
  const conversationKey = `personal-bot:${bot.accountId}`;
  const topicAtt = useTopicAttachments();
  const attachments = museCanAttach ? topicAtt.getAttachments(conversationKey) : EMPTY_ATTACHMENTS;
  const draft = drafts[bot.accountId] ?? "";
  const draftRef = useRef(draft);
  draftRef.current = draft;

  const enqueueMuseFiles = useCallback((files: FileList | File[]) => {
    if (!museCanAttach) return;
    const list = [...files].filter(Boolean);
    if (!list.length) return;
    const existingCount = topicAtt.getAttachments(conversationKey).length;
    const valid: File[] = [];
    let firstError: string | undefined;
    for (const file of list) {
      const err = validateMuseSdkFile(file);
      if (err) {
        firstError ??= err;
        continue;
      }
      if (existingCount + valid.length >= P.MUSE_SDK_MAX_IMAGES_PER_MESSAGE) {
        firstError ??= t(
          `单次最多向 Meta Muse 发送 ${P.MUSE_SDK_MAX_IMAGES_PER_MESSAGE} 张图片。`,
          `Up to ${P.MUSE_SDK_MAX_IMAGES_PER_MESSAGE} images per message for Meta Muse.`,
        );
        break;
      }
      valid.push(file);
    }
    if (firstError) setError(firstError);
    else setError(null);
    if (valid.length) topicAtt.enqueueFiles(conversationKey, valid);
  }, [conversationKey, museCanAttach, t, topicAtt]);

  const setDraftFor = useCallback((accountId: string, next: string) => {
    if (accountId === activeAccountRef.current) draftRef.current = next;
    setDrafts((prev) => (prev[accountId] === next ? prev : { ...prev, [accountId]: next }));
  }, []);

  const loadMessages = useCallback(async () => {
    if (!connected) return;
    const targetAccountId = bot.accountId;
    const sequence = ++loadSequence.current;
    const current = () => sequence === loadSequence.current && activeAccountRef.current === targetAccountId;
    try {
      const res = await kuloRest.listPersonalBotMessages(targetAccountId);
      if (!current()) return;
      setMessages(res.messages);
      setError(null);
    } catch (e) {
      if (!current()) return;
      setError(errMsg(e, "无法加载对话记录", "Could not load conversation"));
    } finally {
      if (current()) setLoading(false);
    }
  }, [bot.accountId, connected]);

  useEffect(() => {
    lastMarkedBotMsgIdRef.current = null;
    nearBottomRef.current = true;
    setShowToBottom(false);
    setLoading(initialMessages === undefined);
    setMessages(initialMessages ? [...initialMessages] : []);
    setPendingMessages([]);
    setError(null);
  }, [bot.accountId]);

  useEffect(() => {
    void loadMessages();
    return () => { loadSequence.current++; };
  }, [loadMessages]);

  useEffect(() => {
    if (!connected) { lastMarkedBotMsgIdRef.current = null; return; }
    if (!viewingConversation || !focused || showToBottom || !nearBottomRef.current || loading || error || !bot.unreadCount) return;
    // Account counters and messages are fetched separately. Wait for the matching view.
    const latest = messages.at(-1);
    if (!latest || latest.accountId !== bot.accountId || latest.createdAt < (bot.lastMessageAt ?? 0)) return;
    const reply = messages.findLast((m) => m.direction === "bot" && m.accountId === bot.accountId);
    if (!reply?.id || lastMarkedBotMsgIdRef.current === reply.id) return;
    lastMarkedBotMsgIdRef.current = reply.id;
    onMarkRead(bot.accountId, reply.id);
  }, [connected, viewingConversation, focused, showToBottom, loading, error, bot.accountId, bot.unreadCount, bot.lastMessageAt, messages, onMarkRead]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onUpdated = (ev: Event) => {
      const detail = (ev as CustomEvent<{ accountId?: string }>).detail;
      if (!detail?.accountId || detail.accountId === bot.accountId) void loadMessages();
    };
    window.addEventListener("kulo:personal-bots-updated", onUpdated);
    return () => window.removeEventListener("kulo:personal-bots-updated", onUpdated);
  }, [bot.accountId, loadMessages]);

  const displayMessages: DisplayPersonalBotMessage[] = pendingMessages.length
    ? [...messages, ...pendingMessages]
    : messages;
  const deliveryNow = usePersonalBotQuietClock(displayMessages, bot);
  const trailingWorking = useMemo(() => resolveTrailingWorkingStatus(displayMessages), [displayMessages]);
  const groupFlags = useMemo(
    () => resolveChatGroupFlags(displayMessages.map((m) => ({
      role: m.direction === "user" ? "user" : m.direction === "system" ? "system_note" : "assistant", createdAt: m.createdAt,
    }))),
    [displayMessages],
  );

  const retryMessage = useCallback(async (messageId: string) => {
    const targetAccountId = bot.accountId;
    const res = await kuloRest.retryPersonalBotMessage(targetAccountId, messageId);
    if (activeAccountRef.current !== targetAccountId) return;
    setMessages((prev) => mergeServerMessages(prev, res.message));
  }, [bot.accountId]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    const near = dist <= 80;
    nearBottomRef.current = near;
    setShowToBottom(!near && el.scrollHeight > el.clientHeight + 80);
  }, []);

  const jumpToLatest = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    nearBottomRef.current = true;
    setShowToBottom(false);
    el.scrollTop = el.scrollHeight;
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !nearBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [displayMessages.length, loading]);

  const submit = async () => {
    const text = draftRef.current.trim();
    const readyAtts = museCanAttach
      ? topicAtt.getAttachments(conversationKey).filter((a) => a.status === "ready" && a.attachment)
      : [];
    const attachmentIds = readyAtts.map((a) => a.attachment!.id);
    if (receiveOnly || (!text && attachmentIds.length === 0) || !connected) return;
    const targetAccountId = bot.accountId;
    const targetConvKey = conversationKey;
    const now = Date.now();
    const clientId = `optimistic_${now}_${Math.random().toString(36).slice(2, 8)}`;
    const optimisticArtifacts: P.PersonalBotMessageArtifact[] | undefined = readyAtts.length
      ? readyAtts.map((a) => ({
        name: a.name,
        mimeType: a.mimeType,
        url: a.previewUrl || a.attachment?.url,
      }))
      : undefined;
    const optimisticMsg: DisplayPersonalBotMessage = {
      id: clientId,
      accountId: targetAccountId,
      direction: "user",
      text,
      artifacts: optimisticArtifacts,
      status: "queued",
      createdAt: now,
      updatedAt: now,
      optimistic: true,
    };
    nearBottomRef.current = true;
    setShowToBottom(false);
    setDraftFor(targetAccountId, "");
    if (readyAtts.length) topicAtt.clearAttachments(targetConvKey);
    setError(null);
    setPendingMessages((prev) => [...prev, optimisticMsg]);
    try {
      const res = await kuloRest.sendPersonalBotMessage(
        targetAccountId,
        text,
        attachmentIds.length ? attachmentIds : undefined,
      );
      if (activeAccountRef.current !== targetAccountId) return;
      setPendingMessages((prev) => prev.filter((m) => m.id !== clientId));
      setMessages((prev) => mergeServerMessages(prev, res.message));
    } catch (e) {
      if (activeAccountRef.current !== targetAccountId) return;
      setPendingMessages((prev) => prev.filter((m) => m.id !== clientId));
      if (text) setDrafts((prev) => (prev[targetAccountId]?.trim() ? prev : { ...prev, [targetAccountId]: text }));
      if (readyAtts.length) topicAtt.restoreAttachments(targetConvKey, readyAtts);
      setDraftRevision((v) => v + 1);
      setError(errMsg(e, "发送失败", "Could not send message"));
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {error && (
        <div className="shrink-0 px-4 pt-3">
          <StatusAlert
            status="danger"
            action={<Button size="sm" variant="tertiary" onPress={() => void loadMessages()}>{t("重试", "Retry")}</Button>}
          >
            {error}
          </StatusAlert>
        </div>
      )}

      {!bot.connected && !bot.lastSeenAt && (
        <div className="shrink-0 px-4 pt-3">
          <StatusAlert
            status="default"
            title={t(`${name} 尚未完成连接`, `${name} is not linked yet`)}
            action={<Button size="sm" variant="secondary" onPress={onOpenSettings}>{t("完成连接", "Finish linking")}</Button>}
          >
            {receiveOnly
              ? t("完成一次授权后，对方主动推送的汇报与消息会自动同步到这里。",
                "Once linked, updates and messages pushed by this agent sync here automatically.")
              : t("完成一次授权后，对方主动推送的汇报和你发送的任务都会自动同步到这里。",
                "Once linked, updates from this agent and messages you send here sync automatically.")}
          </StatusAlert>
        </div>
      )}

      {!receiveOnly && (bot.hasWebhook || bot.hasMuseSdk) && bot.lastPushError && (
        <div className="shrink-0 px-4 pt-3">
          <StatusAlert
            status="danger"
            title={t("实时推送失败", "Live push failed")}
            action={(
              <Button size="sm" variant="secondary" onPress={onOpenSettings}>
                {bot.hasMuseSdk ? t("检查 SDK 配置", "Check SDK config") : t("检查 Webhook", "Check webhook")}
              </Button>
            )}
          >
            {bot.lastPushError}
          </StatusAlert>
        </div>
      )}

      <ConversationScene
        conversationKey={conversationKey}
        empty={displayMessages.length === 0}
        ready={!loading}
        welcomeTitle={receiveOnly
          ? t(`等待接收 ${name} 的消息`, `Waiting for messages from ${name}`)
          : t(`想和 ${name} 聊点什么？`, `What would you like to ask ${name}?`)}
        onChooseRecommendation={noopRecommend}
        transcript={(
          <div className="kulo-chat-stage">
            <div
              ref={scrollRef}
              className="mc-chat-scroll flex-1 overflow-y-auto px-4 py-4"
              onScroll={handleScroll}
            >
              <div key={bot.accountId} className="kulo-conversation-stream">
                {displayMessages.map((msg, idx) => (
                  <PersonalBotMessageRow
                    key={msg.id}
                    msg={msg}
                    bot={bot}
                    botName={name}
                    connected={connected}
                    bubbleMode={bubbleMode}
                    continued={groupFlags[idx]?.continued ?? false}
                    hasNextSame={groupFlags[idx]?.hasNextSame ?? false}
                    deliveryNow={deliveryNow}
                    userAvatar={userProfile.userAvatar}
                    userName={userProfile.userName}
                    onRetryMessage={retryMessage}
                    onOpenSettings={onOpenSettings}
                    onPreviewImage={onPreviewImage}
                    onHandOffToKulo={onHandOffToKulo}
                  />
                ))}
                {trailingWorking && (
                  <PersonalBotWorkingRow
                    bot={bot}
                    botName={name}
                    status={trailingWorking}
                    bubbleMode={bubbleMode}
                  />
                )}
              </div>
            </div>
          </div>
        )}
        composer={(
          <>
            {showToBottom && (
              <Button
                isIconOnly
                variant="secondary"
                size="sm"
                className="kulo-jump-to-latest absolute -top-9 right-6"
                aria-label={t("回到最新消息", "Jump to latest")}
                onPress={jumpToLatest}
              >
                <KuloIcon name="chevron-down" size={18} />
              </Button>
            )}
            <KuloComposer
              draftText={receiveOnly ? "" : draft}
              draftRevision={draftRevision}
              onDraftTextChange={(next) => { if (!receiveOnly) setDraftFor(bot.accountId, next); }}
              attachments={attachments}
              onEnqueueFiles={museCanAttach ? enqueueMuseFiles : noopFiles}
              onRemoveAttachment={museCanAttach ? (id) => topicAtt.removeAttachment(conversationKey, id) : noopRemove}
              onRetryAttachment={museCanAttach ? (id) => topicAtt.retryAttachment(conversationKey, id) : undefined}
              onCancelAttachment={museCanAttach ? (id) => topicAtt.cancelAttachment(conversationKey, id) : undefined}
              onPreviewImage={onPreviewImage}
              onSubmit={() => void submit()}
              connected={connected}
              canQueueMessages={!receiveOnly && connected}
              inputDisabled={receiveOnly}
              isSendDisabled={receiveOnly}
              allowAttachments={museCanAttach}
              fileAccept={museCanAttach ? MUSE_SDK_ACCEPT : undefined}
              allowVoice={false}
              placeholder={receiveOnly
                ? t(`暂不支持向 ${name} 发送消息`, `Sending to ${name} is not supported yet`)
                : composerPlaceholder(name)}
              textareaRef={textareaRef}
              conversationKey={conversationKey}
            />
          </>
        )}
      />
    </div>
  );
}
