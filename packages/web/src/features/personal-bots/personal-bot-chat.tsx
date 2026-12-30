import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, toast } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { StatusAlert } from "../../components/ui-primitives";
import { UserAvatar } from "../../components/user-avatar";
import { useUserProfilePreferences, type UserAvatarValue } from "../../components/user-profile-preferences";
import { errMsg, kuloRest } from "../../kulo-api";
import { KuloComposer, type DraftAttachment, type PreviewableImage } from "../../kulo-composer";
import { KuloIcon } from "../../kulo-icon";
import { useI18n } from "../../kulo-i18n";
import { KuloMarkdown } from "../../kulo-markdown";
import { BubbleTime, bubbleActionEvents } from "../chat/bubble-meta";
import { resolveChatGroupFlags, splitBubbleMarkdownSegments } from "../chat/chat-bubble-layout";
import { useChatDisplayPreferences } from "../chat/chat-display-preferences";
import { ConversationScene } from "../chat/conversation-scene";
import { useConversationFocus } from "../chat/use-conversation-focus";
import { formatMessageTime } from "../chat/message-actions";
import { useClipboardCopy } from "../chat/message-motion";
import { SenderAvatar } from "../chat/sender-avatar";
import { PersonalBotAvatar } from "./personal-bot-avatar";
import { personalBotDisplayName, personalBotMessageStatusLabel } from "./personal-bot-catalog";
import "../chat/chat-bubbles.css";
import "../chat/chat-content.css";
import "../chat/chat-ui.css";
import "./personal-bots.css";

type DisplayPersonalBotMessage = P.PersonalBotMessageRecord & { optimistic?: boolean };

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
  if (prev.some(m => m.id === incoming.id)) return [...prev];
  return [...prev, incoming].sort((a, b) => a.createdAt - b.createdAt);
}

function PersonalBotMessageRow({
  msg,
  bot,
  botName,
  bubbleMode,
  continued,
  hasNextSame,
  userAvatar,
  userName,
  onPreviewImage,
  onHandOffToKulo,
}: {
  msg: DisplayPersonalBotMessage;
  bot: P.PersonalBridgeAccountView;
  botName: string;
  bubbleMode: boolean;
  continued: boolean;
  hasNextSame: boolean;
  userAvatar: UserAvatarValue;
  userName: string;
  onPreviewImage?: (image: PreviewableImage) => void;
  onHandOffToKulo: (prompt: string) => void;
}) {
  const { t } = useI18n();
  const { copied, copy } = useClipboardCopy((message) => toast.danger(message));
  const ts = formatMessageTime(msg.createdAt);
  const clock = bubbleMode && !hasNextSame && ts && <BubbleTime label={ts.label} />;
  const events = bubbleMode ? bubbleActionEvents : undefined;

  if (msg.direction === "system") {
    return (
      <div className="max-w-full self-center break-words rounded-2xl bg-surface-secondary px-3 py-1 text-center text-xs text-muted">
        {msg.text}
      </div>
    );
  }

  if (msg.direction === "user") {
    const name = userName || t("我", "Me");
    const statusNote = msg.optimistic ? t("发送中…", "Sending…") : personalBotMessageStatusLabel(msg.status);
    const userContent = (
      <div {...events} className="kulo-message-with-actions" data-role="user">
        <div className="kulo-chat-content" data-role="user">
          <div className="flex w-full max-w-full flex-col items-end gap-1">
            <div className="mc-user-message kulo-chat-user-text">{msg.text}{clock}</div>
            {statusNote && (
              <div className="flex max-w-full flex-wrap items-center justify-end gap-1.5 text-xs text-muted">
                <span
                  className={msg.status === "failed" ? "min-w-0 max-w-full break-words text-danger" : undefined}
                  role={msg.status === "failed" ? "alert" : "status"}
                >
                  {statusNote}
                </span>
              </div>
            )}
          </div>
        </div>
        {(ts || msg.text) && (
          <div className="kulo-message-footer">
            {bubbleMode && <span className="kulo-bubble-by">{name}</span>}
            {ts && <time className="kulo-message-timestamp" dateTime={ts.dateTime} title={ts.title}>{ts.label}</time>}
            {msg.text && (
              <div className="kulo-message-actions">
                <Button
                  size="sm"
                  variant="ghost"
                  className="kulo-message-action"
                  aria-label={t("复制消息", "Copy message")}
                  onPress={() => copy(msg.text)}
                >
                  <KuloIcon name="copy" size={12} />
                  {copied ? t("已复制", "Copied") : t("复制", "Copy")}
                </Button>
              </div>
            )}
          </div>
        )}
      </div>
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
  const bubbleSegments = bubbleMode ? splitBubbleMarkdownSegments(msg.text) : null;
  const firstProseIndex = bubbleSegments ? bubbleSegments.findIndex((s) => s.kind === "prose") : -1;

  const botArticle = (
    <article className="flex w-full min-w-0 flex-col gap-2.5">
      <div {...events} className="kulo-message-with-actions" data-role="assistant">
        <div className="kulo-chat-content" data-role="assistant">
          {bubbleSegments ? (
            <div className="kulo-chat-bubble-stack">
              {msg.title && firstProseIndex !== 0 && (
                <div className="kulo-assistant-bubble">
                  <h3 className="kulo-section-title m-0">{msg.title}</h3>
                </div>
              )}
              {bubbleSegments.map((seg, idx) => (
                <div key={`${msg.id}:seg:${idx}`} className={seg.kind === "prose" ? "kulo-assistant-bubble" : "kulo-chat-breakout"}>
                  {idx === 0 && seg.kind === "prose" && msg.title && (
                    <h3 className="kulo-section-title kulo-assistant-bubble-title">{msg.title}</h3>
                  )}
                  <KuloMarkdown text={seg.text} onPreviewImage={onPreviewImage} />
                  {idx === bubbleSegments.length - 1 && seg.kind === "prose" && !msg.artifacts?.length && !msg.actionUrl && clock}
                </div>
              ))}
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
        {(ts || copyPayload) && (
          <div className="kulo-message-footer">
            {bubbleMode && <span className="kulo-bubble-by">{botName}</span>}
            {ts && <time className="kulo-message-timestamp" dateTime={ts.dateTime} title={ts.title}>{ts.label}</time>}
            {copyPayload && (
              <div className="kulo-message-actions">
                <Button
                  size="sm"
                  variant="ghost"
                  className="kulo-message-action"
                  aria-label={t("复制消息", "Copy message")}
                  onPress={() => copy(copyPayload)}
                >
                  <KuloIcon name="copy" size={12} />
                  {copied ? t("已复制", "Copied") : t("复制", "Copy")}
                </Button>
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
              </div>
            )}
          </div>
        )}
      </div>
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
  const conversationKey = `personal-bot:${bot.accountId}`;
  const draft = drafts[bot.accountId] ?? "";
  const draftRef = useRef(draft);
  draftRef.current = draft;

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
  const groupFlags = useMemo(
    () => resolveChatGroupFlags(displayMessages.map((m) => ({
      role: m.direction === "user" ? "user" : m.direction === "system" ? "system_note" : "assistant", createdAt: m.createdAt,
    }))),
    [displayMessages],
  );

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
    if (!text || !connected) return;
    const targetAccountId = bot.accountId;
    const now = Date.now();
    const clientId = `optimistic_${now}_${Math.random().toString(36).slice(2, 8)}`;
    const optimisticMsg: DisplayPersonalBotMessage = {
      id: clientId,
      accountId: targetAccountId,
      direction: "user",
      text,
      status: "queued",
      createdAt: now,
      updatedAt: now,
      optimistic: true,
    };
    nearBottomRef.current = true;
    setShowToBottom(false);
    setDraftFor(targetAccountId, "");
    setError(null);
    setPendingMessages((prev) => [...prev, optimisticMsg]);
    try {
      const res = await kuloRest.sendPersonalBotMessage(targetAccountId, text);
      if (activeAccountRef.current !== targetAccountId) return;
      setPendingMessages((prev) => prev.filter((m) => m.id !== clientId));
      setMessages((prev) => mergeServerMessages(prev, res.message));
    } catch (e) {
      if (activeAccountRef.current !== targetAccountId) return;
      setPendingMessages((prev) => prev.filter((m) => m.id !== clientId));
      setDrafts((prev) => (prev[targetAccountId]?.trim() ? prev : { ...prev, [targetAccountId]: text }));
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
            {t("完成一次授权后，对方主动推送的汇报和你发送的任务都会自动同步到这里。",
              "Once linked, updates from this agent and messages you send here sync automatically.")}
          </StatusAlert>
        </div>
      )}

      <ConversationScene
        conversationKey={conversationKey}
        empty={displayMessages.length === 0}
        ready={!loading}
        welcomeTitle={t(`想和 ${name} 聊点什么？`, `What would you like to ask ${name}?`)}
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
                    bubbleMode={bubbleMode}
                    continued={groupFlags[idx]?.continued ?? false}
                    hasNextSame={groupFlags[idx]?.hasNextSame ?? false}
                    userAvatar={userProfile.userAvatar}
                    userName={userProfile.userName}
                    onPreviewImage={onPreviewImage}
                    onHandOffToKulo={onHandOffToKulo}
                  />
                ))}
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
              draftText={draft}
              draftRevision={draftRevision}
              onDraftTextChange={(next) => setDraftFor(bot.accountId, next)}
              attachments={EMPTY_ATTACHMENTS}
              onEnqueueFiles={noopFiles}
              onRemoveAttachment={noopRemove}
              onSubmit={() => void submit()}
              connected={connected}
              canQueueMessages={connected}
              allowAttachments={false}
              allowVoice={false}
              placeholder={t(`给 ${name} 发消息···`, `Message ${name}…`)}
              textareaRef={textareaRef}
              conversationKey={conversationKey}
            />
          </>
        )}
      />
    </div>
  );
}
