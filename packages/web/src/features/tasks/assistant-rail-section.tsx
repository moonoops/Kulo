import { useEffect, useMemo, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { Button, Card, Dropdown, Label } from "@heroui/react";
import { compareAssistantItems, isAssistantDecisionItem as isDec, isAssistantItemExpired as isExp } from "@kulo/protocol";
import type { AssistantItemAction as Act, AssistantItemView as Item } from "@kulo/protocol";
import { AppModal } from "../../components/ui-primitives";
import { apiRequest } from "../../kulo-api";
import { translate, useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { localizeNeutralHealthSummary as locHealth } from "../notifications/session-notification-format";
import { BusyIcon, TipIconButton } from "./quota-resume-popover";
import * as M from "./task-model";

type DismissRes = { dismissedIds: string[] };
type DivRef = RefObject<HTMLDivElement | null>;
export type AssistantDismissAllHandler = (items: readonly Item[]) => Promise<DismissRes | void> | DismissRes | void;
export type AssistantItemActionHandler = (item: Item, action: Act) => Promise<void> | void;

const TXT = "min-w-0 text-xs font-normal";
const CLAMP = `line-clamp-2 w-full ${TXT}`;
const PREV = `${CLAMP} border-s-2 border-border ps-2 text-foreground`;
const nonEmpty = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const isFullTextOutboundKind = (kind: string | undefined) => kind === "lark_send_reply" || kind === "spark_create_draft";
const RAW_LARK_CHAT_ID_RE = /^oc_[A-Za-z0-9._-]+$/i;
const RAW_OPAQUE_ENV_ID_RE = /^(?:env[-_]|node[-_]|[0-9a-f]{16,})/i;
const RAW_OPAQUE_THREAD_ID_RE = /^(?:thr[-_]|thread[-_]|omt[-_]|om[-_]|msg[-_]|[0-9a-f-]{16,})/i;
const GENERIC_LARK_CHAT_PLACEHOLDER_RE =
  /^(?:飞书|lark|feishu)?\s*(?:当前)?(?:私聊|单聊|群聊|群组|话题|会话|聊天|消息|chat|p2p|dm|direct\s*message|private\s*chat|group(?:\s*chat)?|topic|thread|conversation)$/iu;
const shortDistinguisher = (raw: string): string => {
  let h = 2166136261;
  for (let i = 0; i < raw.length; i++) h = Math.imul(h ^ raw.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36).padStart(4, "0").slice(-4).toUpperCase();
};
const qualifyLarkChatLabel = (label: string | undefined, distKey: string | undefined): string | undefined => {
  if (!label || RAW_LARK_CHAT_ID_RE.test(label)) return undefined;
  if (!/\(#[A-Z0-9]{4}\)/.test(label) && GENERIC_LARK_CHAT_PLACEHOLDER_RE.test(label)) {
    return distKey ? `${label} (#${shortDistinguisher(distKey)})` : undefined;
  }
  return label;
};

export function buildAssistantConfirmationReview(
  it: Item,
  t: (zh: string, en: string) => string = translate,
): { title: string; fullBody: string; rows: Array<{ label: string; value: string }> } | undefined {
  const pa = it.pendingAction;
  if (!pa || !isFullTextOutboundKind(pa.kind)) return undefined;
  const b = pa.binding;
  const p = pa.params ?? {};
  const fullBody = pa.fullBody ?? nonEmpty(p.body) ?? nonEmpty(p.text) ?? pa.previewText;
  const rawEnv = nonEmpty(b?.envId) ?? nonEmpty(pa.envId);
  const device = nonEmpty(it.envName)
    ?? (rawEnv === "local" ? t("本机", "This device") : rawEnv && !RAW_OPAQUE_ENV_ID_RE.test(rawEnv) ? rawEnv : undefined);
  const profile = nonEmpty(b?.profile) ?? nonEmpty(p.profile);
  const accountId = nonEmpty(b?.accountId);
  const account = accountId?.includes("@")
    ? (profile && profile !== "default" ? `${profile} · ${accountId}` : accountId)
    : profile
      ? (profile === "default" ? t("默认个人账号", "Default account") : profile)
      : undefined;
  const targetLbl = nonEmpty(pa.targetLabel);
  const rawChat = nonEmpty(b?.chatId) ?? nonEmpty(p.chatId);
  const trustedChatName = nonEmpty(b?.chatName);
  const larkDistKey = rawChat ?? targetLbl ?? nonEmpty(pa.actionId);
  const recipient = pa.kind === "lark_send_reply"
    ? (qualifyLarkChatLabel(trustedChatName, larkDistKey)
        ?? qualifyLarkChatLabel(targetLbl, larkDistKey)
        ?? qualifyLarkChatLabel(rawChat, larkDistKey)
        ?? (rawChat || targetLbl
          ? t(`当前飞书会话 (#${shortDistinguisher(larkDistKey!)})`, `Feishu chat (#${shortDistinguisher(larkDistKey!)})`)
          : undefined))
    : (nonEmpty(b?.recipient) ?? nonEmpty(p.to) ?? targetLbl);
  const subject = nonEmpty(b?.subject) ?? nonEmpty(p.subject);
  const rawThread = nonEmpty(b?.threadId) ?? nonEmpty(p.replyToThreadId) ?? nonEmpty(p.threadId);
  const rawReplyMsg = nonEmpty(b?.replyToMessageId) ?? nonEmpty(p.replyToMessageId);
  const targetSender = nonEmpty(b?.replyTargetSender);
  const targetPreview = nonEmpty(b?.replyTargetPreview);
  const larkAnchorDesc = targetSender && targetPreview
    ? `${targetSender}：「${targetPreview}」`
    : targetPreview
      ? `「${targetPreview}」`
      : targetSender;
  const larkAnchorFallbackTag = rawReplyMsg || rawThread ? ` (#${shortDistinguisher(`${rawThread ?? ""}:${rawReplyMsg ?? ""}`)})` : "";
  const replyTarget = pa.kind === "lark_send_reply"
    ? (rawThread && rawReplyMsg
        ? (larkAnchorDesc
            ? `${t("话题内回复", "Thread reply")} · ${larkAnchorDesc}`
            : `${t("话题内指定消息", "Message in thread")}${larkAnchorFallbackTag}`)
        : rawThread
          ? (larkAnchorDesc
              ? `${t("话题回复", "Thread reply")} · ${larkAnchorDesc}`
              : `${t("话题回复", "Thread reply")}${larkAnchorFallbackTag}`)
          : rawReplyMsg
            ? (larkAnchorDesc ?? `${t("指定消息", "Specific message")}${larkAnchorFallbackTag}`)
            : undefined)
    : rawThread
      ? (RAW_OPAQUE_THREAD_ID_RE.test(rawThread) ? t("原邮件线索", "Original email thread") : rawThread)
      : undefined;
  const rows: Array<{ label: string; value: string }> = [];
  if (device) rows.push({ label: t("设备", "Device"), value: device });
  if (account) rows.push({ label: t("账号", "Account"), value: account });
  if (recipient) rows.push({ label: pa.kind === "lark_send_reply" ? t("目标会话", "Target chat") : t("收件人", "Recipient"), value: recipient });
  if (subject) rows.push({ label: t("主题", "Subject"), value: subject });
  if (replyTarget) rows.push({ label: t("回复目标", "Reply target"), value: replyTarget });
  return { title: it.title, fullBody, rows };
}

function ageLabel(ts: number, now: number) {
  const m = Math.floor(Math.max(0, now - ts) / 60_000);
  if (m < 1) return translate("刚刚", "Just now");
  if (m < 60) return translate(`${m} 分钟前`, `${m}m ago`);
  const h = Math.floor(m / 60);
  return h < 24 ? translate(`${h} 小时前`, `${h}h ago`) : translate(`${Math.floor(h / 24)} 天前`, `${Math.floor(h / 24)}d ago`);
}

export const visibleAssistantItems = (xs: readonly Item[], now: number, keep: M.IdSet = new Set(), hidden: ReadonlyMap<string, number> = new Map()) =>
  xs.filter((i) => hidden.get(i.id) !== i.revision && (!isExp(i, now) || keep.has(i.id))).sort(compareAssistantItems);

export function partitionAssistantItems(xs: readonly Item[], exp: boolean, busy: M.IdSet = new Set()) {
  const lim = Math.max(3, xs.filter(isDec).length);
  const displayed = exp ? [...xs] : xs.slice(0, lim);
  return { displayed, hiddenCount: xs.length - displayed.length, overflowCount: Math.max(0, xs.length - lim), dismissibleItems: xs.filter((i) => !isDec(i) && !busy.has(i.id)) };
}

export function useAssistantRailState(xs: readonly Item[], now: number) {
  const [busyIds, setBusyIds] = useState<M.IdSet>(() => new Set());
  const [hoveredId, setHoveredId] = useState<string>();
  const [focusedId, setFocusedId] = useState<string>();
  const [openMenuId, setOpenMenuId] = useState<string>();
  const [reviewId, setReviewId] = useState<string>();
  const [optimisticDismissed, setOptimisticDismissed] = useState<ReadonlyMap<string, number>>(() => new Map());
  useEffect(() => setOptimisticDismissed((cur) => {
    if (!cur.size) return cur;
    const live = new Map(xs.map((i) => [i.id, i.revision]));
    const next = new Map([...cur].filter(([id, rev]) => (live.get(id) ?? Infinity) <= rev));
    return next.size === cur.size ? cur : next;
  }), [xs]);
  const visibleItems = useMemo(
    () => visibleAssistantItems(xs, now, M.idSet([hoveredId, focusedId, openMenuId, reviewId, ...busyIds]), optimisticDismissed),
    [xs, now, hoveredId, focusedId, openMenuId, reviewId, busyIds, optimisticDismissed],
  );
  useEffect(() => {
    if (reviewId && !visibleItems.some((i) => i.id === reviewId)) setReviewId(undefined);
  }, [reviewId, visibleItems]);
  return {
    visibleItems, busyIds, setBusyIds, hoveredId, setHoveredId, focusedId, setFocusedId,
    openMenuId, setOpenMenuId, reviewId, setReviewId, optimisticDismissed, setOptimisticDismissed,
  };
}
type FullRailState = ReturnType<typeof useAssistantRailState>;
type RailState = Omit<FullRailState, "reviewId" | "setReviewId"> & {
  reviewId?: string | undefined;
  setReviewId?: Dispatch<SetStateAction<string | undefined>>;
};

export function AssistantRailSection(p: {
  state: RailState; now: number; hasTasks: boolean; connected: boolean;
  onAssistantItemAction?: AssistantItemActionHandler; onAssistantDismissAll?: AssistantDismissAllHandler;
  onActionError: (message: string | null) => void; scrollRef: DivRef; listRef: DivRef;
}) {
  const { state: st, now, connected: conn, onAssistantItemAction: onAct, onActionError: onErr } = p;
  const { t } = useI18n();
  const [exp, setExp] = useState(false);
  const [clr, setClr] = useState(false);
  const [localReviewId, setLocalReviewId] = useState<string>();
  const reviewId = st.setReviewId ? st.reviewId : localReviewId;
  const setReviewId = st.setReviewId ?? setLocalReviewId;
  const { displayed: disp, hiddenCount: hid, overflowCount: over, dismissibleItems: dism } = useMemo(() => partitionAssistantItems(st.visibleItems, exp, st.busyIds), [st.visibleItems, exp, st.busyIds]);
  useEffect(() => {
    if (!over && exp) setExp(false);
  }, [over, exp]);
  if (!st.visibleItems.length) return null;

  const canRun = Boolean(onAct && conn && !clr);
  const focusAt = (idx: number) => M.focusLater(() => {
    const cards = [...(p.scrollRef.current?.querySelectorAll('[data-assistant-open="true"]') ?? [])];
    return cards[Math.min(idx, cards.length - 1)] ?? p.listRef.current?.querySelector(".kulo-task-card-button") ?? p.scrollRef.current;
  });
  const runAct = (it: Item, act: Act) => {
    if (!canRun || st.busyIds.has(it.id)) return;
    const idx = Math.max(0, disp.findIndex((x) => x.id === it.id));
    M.updateIdSet(st.setBusyIds, it.id, true);
    void M.runGuarded(async () => {
      await onAct!(it, act);
      if (act !== "promote_to_topic") focusAt(idx);
    }, onErr, t("处理事项失败，请重试。", "Failed to update item. Try again."), () => M.updateIdSet(st.setBusyIds, it.id, false));
  };
  const clearAll = () => {
    if (!canRun || st.busyIds.size > 0 || !dism.length) return;
    setClr(true);
    void M.runGuarded(async () => {
      const res = p.onAssistantDismissAll
        ? await p.onAssistantDismissAll(dism)
        : await apiRequest<DismissRes>("/api/assistant/items/dismiss", {
          method: "POST", body: { items: dism.map((i) => ({ id: i.id, expectedRevision: i.revision, expectedUpdatedAt: i.updatedAt })) },
        });
      const ids = new Set(Array.isArray(res?.dismissedIds) ? res.dismissedIds : dism.map((x) => x.id));
      st.setOptimisticDismissed((cur) => new Map([...cur, ...dism.filter((x) => ids.has(x.id)).map((x) => [x.id, x.revision] as const)]));
      focusAt(0);
    }, onErr, t("清空提醒失败，请重试。", "Failed to dismiss reminders. Try again."), () => setClr(false));
  };

  const card = (it: Item) => {
    const { id, pendingAction: pa, title, summary, sourceLabel: sLbl, kind } = it;
    const sent = pa?.executionState === "dispatched";
    const unk = pa?.executionState === "unknown";
    const busy = (clr && !isDec(it)) || st.busyIds.has(id) || sent;
    const dis = !conn || busy;
    const src = it.envName ? `${sLbl} · ${it.envName}` : sLbl;
    const aria = (zh: string, en: string) => M.labelFor(zh, en, title);
    const notice = pa?.lastError || (unk ? t("操作已发出但未确认结果，请核对目标应用后再收起。", "Action was sent without confirmation. Verify in the target app before dismissing.") : undefined);
    const nextAct = unk ? "acknowledge" : !sent ? (pa ? "confirm_action" : "promote_to_topic") : null;
    const canReviewFull = Boolean(pa && isFullTextOutboundKind(pa.kind));
    const menu = [["promote_to_topic", t("在话题中展开", "Open in topic")], ["mute_app", t(`不再提醒「${sLbl}」`, `Mute ${sLbl}`)]] as const;
    const controls = onAct && (
      <div className="kulo-assistant-card-controls">
        <TipIconButton icon="check" tip={t("知道了", "Got it")} label={aria("知道了：", "Dismiss: ")} dis={dis} pend={busy} onPress={() => runAct(it, "acknowledge")} />
        <Dropdown onOpenChange={(o) => st.setOpenMenuId((c) => (o ? id : c === id ? undefined : c))}>
          <Button isIconOnly size="sm" variant="ghost" aria-label={aria("更多操作：", "More actions: ")} isDisabled={dis}><KuloIcon name="more" size={16} /></Button>
          <Dropdown.Popover placement="bottom end">
            <Dropdown.Menu aria-label={t("事项操作", "Item actions")} onAction={(k) => runAct(it, String(k) as Act)}>
              {menu.map(([mid, text]) => <Dropdown.Item key={mid} id={mid} textValue={text}><Label>{text}</Label></Dropdown.Item>)}
            </Dropdown.Menu>
          </Dropdown.Popover>
        </Dropdown>
      </div>
    );
    const openBtn = (
      <Button variant="ghost" className="kulo-task-card-button" data-assistant-open="true" isDisabled={dis || !onAct} aria-label={aria("展开讨论：", "Open in topic: ")} onPress={() => runAct(it, "promote_to_topic")}>
        <strong className="kulo-task-title" title={title}>{title}</strong>
        {summary && <span className={`${CLAMP} text-muted`}>{locHealth(summary, t)}</span>}
        {it.rulesOnly && <span className={`${TXT} text-muted`}>{t("仅完成规则检查", "Only rules were checked")}</span>}
        {pa?.previewText && <span className={PREV} title={pa.previewText}>{pa.previewText}</span>}
        {notice && <span className={PREV} role="status" title={notice}>{notice}</span>}
        <span className="kulo-task-card-foot">
          <span className={`inline-flex items-center gap-1 whitespace-nowrap ${TXT} text-muted`} title={src}>
            <KuloIcon name={kind === "alert" || unk ? "error" : kind === "decision" ? "help" : "bulb"} size={13} />
            <span className="kulo-task-status-label">{src}</span>
          </span>
          <span className="kulo-task-time">{ageLabel(it.updatedAt, now)}</span>
        </span>
      </Button>
    );
    const hasPrimary = Boolean((pa || it.primaryActionLabel) && onAct);
    return (
      <div className="kulo-task-space" key={id} data-assistant-item-id={id} {...M.hoverFocusProps(id, st.setHoveredId, st.setFocusedId)}>
        <Card variant="secondary" className="kulo-task-card kulo-assistant-card" data-kind={kind}>
          <Card.Content className="kulo-task-card-content">
            <div className="kulo-task-card-main">{openBtn}{controls}</div>
            {(hasPrimary || canReviewFull) && (
              <div className="flex flex-wrap items-center gap-2 px-4 pb-3">
                {canReviewFull ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    aria-label={sent ? undefined : aria("查看全文：", "View full text: ")}
                    isDisabled={!conn || (clr && !isDec(it)) || st.busyIds.has(id) || sent}
                    isPending={busy}
                    onPress={() => setReviewId(id)}
                  >
                    {sent ? t("执行中…", "Running…") : t("查看全文", "View full text")}
                  </Button>
                ) : (
                  <Button size="sm" variant="secondary" isDisabled={dis} isPending={busy} onPress={() => nextAct && runAct(it, nextAct)}>
                    {sent ? t("执行中…", "Running…") : unk ? t("已核对，收起", "Verified, dismiss") : pa?.label ?? it.primaryActionLabel}
                  </Button>
                )}
              </div>
            )}
          </Card.Content>
        </Card>
      </div>
    );
  };
  const showAll = Boolean(onAct && dism.length >= 2);
  const reviewItem = reviewId ? st.visibleItems.find((i) => i.id === reviewId) : undefined;
  const reviewData = reviewItem ? buildAssistantConfirmationReview(reviewItem, t) : undefined;
  const rPa = reviewItem?.pendingAction;
  const rSent = rPa?.executionState === "dispatched";
  const rUnk = rPa?.executionState === "unknown";
  const rBusy = Boolean(reviewItem && ((clr && !isDec(reviewItem)) || st.busyIds.has(reviewItem.id) || rSent));
  const rNext = rUnk ? ("acknowledge" as const) : !rSent ? (rPa ? ("confirm_action" as const) : ("promote_to_topic" as const)) : null;

  return (
    <section className="kulo-assistant-rail-section" aria-label={t("待关注事项", "Items to review")} data-has-tasks={p.hasTasks || undefined}>
      {disp.map(card)}
      {(over > 0 || showAll) && (
        <div className="flex items-center gap-2 pb-2">
          {over > 0 && (
            <Button size="sm" variant="ghost" className="kulo-task-clear-all" aria-expanded={exp} onPress={() => setExp((c) => !c)}>
              <KuloIcon name={exp ? "chevron-up" : "chevron-down"} size={16} />
              {exp ? t("收起", "Show less") : t(`还有 ${hid} 条提醒`, `${hid} more`)}
            </Button>
          )}
          {showAll && (
            <Button size="sm" variant="ghost" className="kulo-task-clear-all ms-auto" aria-label={t("全部知道了", "Dismiss all reminders")} isDisabled={!conn || clr || st.busyIds.size > 0} isPending={clr} onPress={clearAll}>
              <BusyIcon busy={clr} name="check" size={16} />{t("全部知道了", "Dismiss all")}
            </Button>
          )}
        </div>
      )}
      {reviewItem && reviewData && (
        <AppModal
          open
          size="lg"
          title={reviewData.title}
          busy={rBusy}
          onClose={() => setReviewId(undefined)}
          footer={(
            <>
              <Button size="sm" variant="ghost" isDisabled={rBusy} onPress={() => setReviewId(undefined)}>
                {t("关闭", "Close")}
              </Button>
              {onAct && (rPa || reviewItem.primaryActionLabel) && (
                <Button
                  size="sm"
                  variant="secondary"
                  isDisabled={!conn || rBusy}
                  isPending={rBusy}
                  onPress={() => {
                    if (!rNext) return;
                    setReviewId(undefined);
                    runAct(reviewItem, rNext);
                  }}
                >
                  {rSent ? t("执行中…", "Running…") : rUnk ? t("已核对，收起", "Verified, dismiss") : rPa?.label ?? reviewItem.primaryActionLabel}
                </Button>
              )}
            </>
          )}
        >
          <div className="flex flex-col gap-3">
            {reviewData.rows.length > 0 && (
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
                {reviewData.rows.map((r) => (
                  <div key={r.label} className="contents">
                    <dt className="text-muted">{r.label}</dt>
                    <dd className="min-w-0 break-words text-foreground">{r.value}</dd>
                  </div>
                ))}
              </dl>
            )}
            <pre
              data-assistant-full-body="true"
              className="scrollbar max-h-[55vh] overflow-y-auto rounded-xl border border-border bg-surface-secondary p-3 font-sans text-sm whitespace-pre-wrap break-words text-foreground"
            >
              {reviewData.fullBody}
            </pre>
          </div>
        </AppModal>
      )}
    </section>
  );
}
