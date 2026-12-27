import { useEffect, useMemo, useState } from "react";
import { Button, Card, Dropdown, Label } from "@heroui/react";
import { isAssistantDecisionItem, type AssistantItemAction, type AssistantItemView } from "@kulo/protocol";
import { CatAvatar } from "../../components/cat-avatar";
import { useCatPreferences } from "../../components/cat-preferences";
import { AppModal } from "../../components/ui-primitives";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { useKeyedAction } from "../../lib/async-hooks";
import { useChatDisplayPreferences } from "../chat/chat-display-preferences";
import { formatMessageTime } from "../chat/message-actions";
import { SenderAvatar } from "../chat/sender-avatar";
import { localizeNeutralHealthSummary } from "../notifications/session-notification-format";
import { buildAssistantConfirmationReview, visibleAssistantItems, type AssistantItemActionHandler } from "./assistant-rail-section";
import { hoverFocusProps, idSet, updateIdSet } from "./task-model";

type Props = {
  assistantItems: readonly AssistantItemView[];
  agentName: string;
  connected: boolean;
  now?: number;
  onAssistantItemAction?: AssistantItemActionHandler;
};

function AssistantMessage({ item, agentName, connected, onAssistantItemAction, bubble, onMenu, continued }: Omit<Props, "assistantItems"> & {
  item: AssistantItemView; bubble: boolean; onMenu: (open: boolean) => void; continued: boolean;
}) {
  const { t } = useI18n();
  const cat = useCatPreferences();
  const { pendingAction: pending, sourceLabel, title } = item;
  const decision = isAssistantDecisionItem(item);
  const summary = localizeNeutralHealthSummary(item.summary, t);
  const source = [sourceLabel, item.envName].filter(Boolean).join(" · ");
  const timestamp = formatMessageTime(item.updatedAt);
  const [reviewing, setReviewing] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const { busy, error, run } = useKeyedAction(t("处理事项失败，请重试。", "Failed to update item. Try again."));
  const dispatched = pending?.executionState === "dispatched";
  const unknown = pending?.executionState === "unknown";
  const completed = confirmed || pending?.executionState === "confirmed";
  const review = buildAssistantConfirmationReview(item, t);
  const disabled = !connected || !onAssistantItemAction || !!busy || dispatched;
  const actionLabel = unknown ? t("已核对，收起", "Verified, dismiss") : pending?.label;
  const dismiss = !pending || completed ? t("知道了", "Got it")
    : pending.kind === "lark_send_reply" ? t("不发了", "Don't send")
    : pending.kind === "spark_create_draft" ? t("不保存", "Don't save") : t("取消", "Cancel");
  const notice = pending?.lastError || (unknown
    ? t("操作已发出但未确认结果，请核对目标应用后再收起。", "Verify the result in the target app before dismissing.")
    : undefined);
  const act = (action: AssistantItemAction) => {
    if (disabled || !onAssistantItemAction || (unknown && action !== "acknowledge")) return;
    if (action === "confirm_action" && (!pending || completed || (review && !reviewing))) return;
    setReviewing(false);
    void run(action, async () => onAssistantItemAction(item, action), {
      onSuccess: () => { if (action === "confirm_action") setConfirmed(true); },
    });
  };
  const proceed = () => act(unknown ? "acknowledge" : "confirm_action");
  const mute = t(`不再提醒「${sourceLabel}」`, `Mute ${sourceLabel}`);
  const more = !unknown && !dispatched && (
    <Dropdown onOpenChange={onMenu}>
      <Button isIconOnly size="sm" variant="ghost" isDisabled={disabled} isPending={busy === "mute_app"}
        aria-label={t(`更多操作：${title}`, `More actions: ${title}`)}><KuloIcon name="more" size={16} /></Button>
      <Dropdown.Popover placement="bottom end">
        <Dropdown.Menu aria-label={t("事项操作", "Item actions")} onAction={() => act("mute_app")}>
          <Dropdown.Item id="mute_app" textValue={mute}><Label>{mute}</Label></Dropdown.Item>
        </Dropdown.Menu>
      </Dropdown.Popover>
    </Dropdown>
  );
  const controls = (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      {dispatched ? <span role="status" className="text-sm text-muted">{t("执行中…", "Running…")}</span>
        : completed ? <span role="status" className="text-sm text-muted">{t("已确认", "Confirmed")}</span>
        : pending && (
          <Button size="sm" variant="primary" isDisabled={disabled} isPending={busy === "confirm_action"}
            onPress={review ? () => setReviewing(true) : proceed}>
            {review ? t("查看全文", "View full text") : actionLabel}
          </Button>
        )}
      {!unknown && !dispatched && (
        <>
          <Button size="sm" variant={pending ? "ghost" : "secondary"} isDisabled={disabled} isPending={busy === "acknowledge"}
            aria-label={t(`${dismiss}：${title}`, `${dismiss}: ${title}`)} onPress={() => act("acknowledge")}>
            {dismiss}
          </Button>
          <Button size="sm" variant="ghost" data-assistant-open="true" isDisabled={disabled} isPending={busy === "promote_to_topic"}
            aria-label={t(`展开讨论：${title}`, `Open in topic: ${title}`)} onPress={() => act("promote_to_topic")}>
            {(!pending && item.primaryActionLabel) || t("展开讨论", "Discuss in topic")}
          </Button>
          {!decision && more}
        </>
      )}
    </div>
  );
  const text = (
    <div className="kulo-chat-markdown">
      <div className="flex min-w-0 items-center gap-2">
        <span className="min-w-0 flex-1 font-medium [overflow-wrap:anywhere]">{title}</span>
        {decision && more}
      </div>
      {summary && summary !== title && summary !== pending?.previewText && <div className="whitespace-pre-wrap">{summary}</div>}
      {pending?.previewText && <div className={review ? "mt-2 line-clamp-3 whitespace-pre-wrap" : "mt-2 whitespace-pre-wrap"}>{pending.previewText}</div>}
      {item.rulesOnly && <span className="text-xs text-muted">{t("仅完成规则检查", "Only rules were checked")}</span>}
    </div>
  );
  const content = (
    <article aria-label={title} className="flex w-full min-w-0 flex-col items-start gap-2">
      {decision ? (
        <Card variant="secondary" className="kulo-dispatch-card py-3">
          <Card.Content className="flex min-w-0 flex-col gap-2">
            {text}
            {notice && <p className="text-sm break-words text-muted" role="status">{notice}</p>}
            {controls}
          </Card.Content>
        </Card>
      ) : (
        <>
          {bubble ? <div className="kulo-assistant-bubble">{text}</div> : text}
          {controls}
        </>
      )}
      {error && error !== notice && <p className="text-sm break-words text-danger" role="alert">{error}</p>}
      <div className="flex max-w-full items-center gap-2 text-xs text-muted">
        <span className="min-w-0 break-words">{source}</span>
        {timestamp && <time className="kulo-message-timestamp" title={timestamp.title} dateTime={timestamp.dateTime}>{timestamp.label}</time>}
      </div>
    </article>
  );
  return (
    <>
      {bubble ? (
        <div className="kulo-chat-row" data-role="assistant" data-bubble="true">
          <SenderAvatar name={agentName} continued={continued}>
            <CatAvatar appearance={cat.appearance} animated={false} state="idle" className="kulo-chat-cat-avatar" />
          </SenderAvatar>
          <div className="kulo-chat-row-body">
            <span className="kulo-chat-sender" aria-hidden={!continued}>{agentName}</span>
            {content}
          </div>
        </div>
      ) : content}
      {reviewing && review && !dispatched && !completed && (
        <AppModal open size="lg" title={review.title} onClose={() => setReviewing(false)} footer={(
          <>
            <Button size="sm" variant="ghost" onPress={() => setReviewing(false)}>{t("关闭", "Close")}</Button>
            <Button size="sm" variant="primary" isDisabled={disabled} onPress={proceed}>{actionLabel}</Button>
          </>
        )}>
          <div className="flex flex-col gap-3">
            {review.rows.length > 0 && (
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
                {review.rows.map((row) => (
                  <div key={row.label} className="contents">
                    <dt className="text-muted">{row.label}</dt>
                    <dd className="min-w-0 break-words text-foreground">{row.value}</dd>
                  </div>
                ))}
              </dl>
            )}
            <pre data-assistant-full-body="true"
              className="scrollbar max-h-[55vh] overflow-y-auto rounded-xl border border-border bg-surface-secondary p-3 font-sans text-sm whitespace-pre-wrap break-words text-foreground">
              {review.fullBody}
            </pre>
          </div>
        </AppModal>
      )}
    </>
  );
}

export function AssistantChatMessages({ assistantItems, onAssistantItemAction, agentName, connected, now = Date.now() }: Props) {
  const { chatStyle } = useChatDisplayPreferences();
  const [hover, setHover] = useState<string>(), [focus, setFocus] = useState<string>(), [menu, setMenu] = useState<string>();
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [hidden, setHidden] = useState<ReadonlyMap<string, number>>(new Map());
  useEffect(() => setHidden((current) => {
    if (!current.size) return current;
    const next = new Map(assistantItems.filter(i => current.get(i.id) === i.revision).map(i => [i.id, i.revision]));
    return next.size === current.size ? current : next;
  }), [assistantItems]);
  const visible = useMemo(() => visibleAssistantItems(assistantItems, now, idSet([hover, focus, menu, ...busy]), hidden).reverse(),
    [assistantItems, now, hover, focus, menu, busy, hidden]);
  const action: AssistantItemActionHandler | undefined = onAssistantItemAction && (async (item, kind) => {
    updateIdSet(setBusy, item.id, true);
    try {
      await onAssistantItemAction(item, kind);
      if (kind === "acknowledge" || kind === "mute_app") setHidden(prev => new Map(prev).set(item.id, item.revision));
    } finally {
      updateIdSet(setBusy, item.id, false);
    }
  });
  return visible.map((item, index) => (
    <div key={item.id} className="kulo-message-target" data-role="assistant" data-assistant-item-id={item.id}
      {...hoverFocusProps(item.id, setHover, setFocus)}>
      {/* Never carry a confirmation dialog over to revised text or a new execution target. */}
      <AssistantMessage key={item.revision} item={item} agentName={agentName} connected={connected} onAssistantItemAction={action}
        bubble={chatStyle === "bubble"} continued={index !== 0} onMenu={open => setMenu(active => open ? item.id : active === item.id ? undefined : active)} />
    </div>
  ));
}
