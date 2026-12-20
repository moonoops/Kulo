import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Spinner, TextArea, TextField } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { StatusAlert } from "../../components/ui-primitives";
import { errMsg, kuloRest } from "../../kulo-api";
import { KuloIcon } from "../../kulo-icon";
import { useI18n } from "../../kulo-i18n";
import { KuloMarkdown } from "../../kulo-markdown";
import { PersonalBotAvatar } from "./personal-bot-avatar";
import {
  personalBotCatalogItem,
  personalBotDeliveryModeLabel,
  personalBotDisplayName,
  personalBotMessageStatusLabel,
  personalBotStatusText,
} from "./personal-bot-catalog";
import "./personal-bots.css";

function formatMsgTime(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

export function PersonalBotChatView({
  bot,
  connected,
  onMarkRead,
  onOpenSettings,
  onHandOffToKulo,
}: {
  bot: P.PersonalBridgeAccountView;
  connected: boolean;
  onMarkRead: (accountId: string) => void;
  onOpenSettings: () => void;
  onHandOffToKulo: (prompt: string) => void;
}) {
  const { t, language } = useI18n();
  const [messages, setMessages] = useState<P.PersonalBotMessageRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const lastMarkedBotMsgIdRef = useRef<string | null>(null);
  const unreadCountRef = useRef(bot.unreadCount ?? 0);
  unreadCountRef.current = bot.unreadCount ?? 0;

  const name = personalBotDisplayName(bot);
  const status = personalBotStatusText(bot);
  const deliveryLabel = personalBotDeliveryModeLabel(bot);
  const catalog = personalBotCatalogItem(bot.agentKind);

  const loadMessages = useCallback(async () => {
    if (!connected) return;
    try {
      const res = await kuloRest.listPersonalBotMessages(bot.accountId);
      setMessages(res.messages);
      setError(null);
      const latestBot = [...res.messages].reverse().find((m) => m.direction === "bot");
      if (latestBot && unreadCountRef.current > 0 && lastMarkedBotMsgIdRef.current !== latestBot.id) {
        lastMarkedBotMsgIdRef.current = latestBot.id;
        onMarkRead(bot.accountId);
      }
    } catch (e) {
      setError(errMsg(e, "无法加载对话记录", "Could not load conversation"));
    } finally {
      setLoading(false);
    }
  }, [bot.accountId, connected, onMarkRead]);

  useEffect(() => {
    lastMarkedBotMsgIdRef.current = null;
    setLoading(true);
    setMessages([]);
  }, [bot.accountId]);

  useEffect(() => {
    void loadMessages();
  }, [loadMessages]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onUpdated = (ev: Event) => {
      const detail = (ev as CustomEvent<{ accountId?: string }>).detail;
      if (!detail?.accountId || detail.accountId === bot.accountId) void loadMessages();
    };
    window.addEventListener("kulo:personal-bots-updated", onUpdated);
    return () => window.removeEventListener("kulo:personal-bots-updated", onUpdated);
  }, [bot.accountId, loadMessages]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length]);

  const submit = async () => {
    const text = draft.trim();
    if (!text || sending || !connected) return;
    setSending(true);
    setError(null);
    try {
      const res = await kuloRest.sendPersonalBotMessage(bot.accountId, text);
      setMessages((prev) => [...prev, res.message]);
      setDraft("");
    } catch (e) {
      setError(errMsg(e, "发送失败", "Could not send message"));
    } finally {
      setSending(false);
    }
  };

  const bioText = bot.bio?.trim() || (language === "en" ? catalog.enSummary : catalog.zhSummary);
  const caps = (bot.capabilities ?? []).slice(0, 4);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {messages.length > 0 && (
        <div className="kulo-personal-bot-chat-meta shrink-0">
          <span className="inline-flex shrink-0 items-center gap-1.5">
            <span className="kulo-personal-bot-dot" data-tone={status.tone} />
            <span className="kulo-item-description">
              {deliveryLabel ? `${status.label} · ${deliveryLabel}` : status.label}
            </span>
          </span>
          {bioText && <span className="kulo-item-description min-w-0 flex-1 truncate">{bioText}</span>}
          {caps.length > 0 && (
            <span className="kulo-item-description shrink-0">{caps.join(" · ")}</span>
          )}
        </div>
      )}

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
              "Once linked, updates from this bot and messages you send here sync automatically.")}
          </StatusAlert>
        </div>
      )}

      <div ref={scrollRef} className="mc-chat-scroll scrollbar flex-1 overflow-y-auto px-4 py-4">
        <div className="kulo-conversation-stream flex flex-col gap-3">
          {loading ? (
            <div className="flex items-center justify-center py-12">
              <Spinner size="md" aria-label={t("加载对话", "Loading conversation")} />
            </div>
          ) : messages.length === 0 ? (
            <div className="mx-auto flex max-w-[460px] flex-col items-center gap-3 py-14 text-center">
              <PersonalBotAvatar kind={bot.agentKind} name={name} avatarUrl={bot.avatarUrl} size={48} />
              <div className="flex flex-col gap-1">
                <h2 className="kulo-section-title m-0">{name}</h2>
                <p className="kulo-item-description m-0">
                  {bot.bio || (language === "en" ? catalog.enSummary : catalog.zhSummary)}
                </p>
              </div>
              <span className="kulo-item-description">
                {[status.label, deliveryLabel].filter(Boolean).join(" · ")}
              </span>
            </div>
          ) : (
            messages.map((msg) => {
              const statusNote = personalBotMessageStatusLabel(msg.status);
              return (
                <article key={msg.id} className="kulo-personal-bot-chat-bubble" data-direction={msg.direction}>
                  {msg.title && <h3 className="kulo-group-title mt-0 mb-1">{msg.title}</h3>}
                  <div className="text-sm text-foreground">
                    {msg.direction === "bot" ? <KuloMarkdown text={msg.text} /> : <p className="m-0 whitespace-pre-wrap">{msg.text}</p>}
                  </div>
                  {msg.artifacts && msg.artifacts.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-2">
                      {msg.artifacts.map((art, idx) => (
                        art.url ? (
                          <a
                            key={`${art.name}-${idx}`}
                            href={art.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-xs underline text-muted"
                          >
                            {art.name}
                          </a>
                        ) : (
                          <span key={`${art.name}-${idx}`} className="text-xs text-muted">{art.name}</span>
                        )
                      ))}
                    </div>
                  )}
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                    <span className="kulo-item-description">
                      {formatMsgTime(msg.createdAt)}
                      {statusNote ? ` · ${statusNote}` : ""}
                    </span>
                    <div className="flex items-center gap-1.5">
                      {msg.actionUrl && (
                        <Button
                          size="sm"
                          variant="secondary"
                          onPress={() => window.open(msg.actionUrl, "_blank", "noopener,noreferrer")}
                        >
                          {t("去处理", "Open")}
                        </Button>
                      )}
                      {msg.direction === "bot" && (
                        <Button
                          size="sm"
                          variant="ghost"
                          onPress={() => onHandOffToKulo(
                            t(
                              `来自 ${name}${msg.title ? `（${msg.title}）` : ""} 的内容，请帮我跟进处理：\n\n${msg.text}`,
                              `From ${name}${msg.title ? ` (${msg.title})` : ""} — please follow up:\n\n${msg.text}`,
                            ),
                          )}
                        >
                          {t("转交 Kulo", "Send to Kulo")}
                        </Button>
                      )}
                    </div>
                  </div>
                </article>
              );
            })
          )}
        </div>
      </div>

      <div className="mx-auto w-full max-w-[880px] shrink-0 px-4 pt-2 pb-4">
        <div className="kulo-personal-bot-composer">
          <TextField
            className="kulo-context-field min-w-0 flex-1"
            variant="secondary"
            aria-label={t(`给 ${name} 发消息`, `Message ${name}`)}
            value={draft}
            onChange={setDraft}
            isDisabled={!connected || sending}
            fullWidth
          >
            <TextArea
              rows={1}
              className="scrollbar"
              placeholder={t(`给 ${name} 留言或安排异步任务…`, `Send a message or async task to ${name}…`)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                  e.preventDefault();
                  void submit();
                }
              }}
            />
          </TextField>
          <Button
            isIconOnly
            size="sm"
            variant="primary"
            aria-label={t("发送", "Send")}
            isPending={sending}
            isDisabled={!connected || !draft.trim()}
            onPress={() => void submit()}
          >
            <KuloIcon name="send" size={16} />
          </Button>
        </div>
      </div>
    </div>
  );
}
