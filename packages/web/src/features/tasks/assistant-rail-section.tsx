import { compareAssistantItems, isAssistantItemExpired } from "@kulo/protocol";
import type { AssistantItemAction as Act, AssistantItemView as Item } from "@kulo/protocol";
import { translate } from "../../kulo-i18n";

export type AssistantItemActionHandler = (item: Item, action: Act) => Promise<void> | void;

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

// A newer revision replaces only the same item. Two actions may legitimately
// share a situation while the result of a previous action remains unknown.
export function visibleAssistantItems(
  items: readonly Item[], now: number, keep: ReadonlySet<string> = new Set(), hidden: ReadonlyMap<string, number> = new Map(),
) {
  const current = new Map<string, Item>();
  for (const item of items) {
    const prev = current.get(item.id);
    if (!prev || prev.revision < item.revision || (prev.revision === item.revision && prev.updatedAt < item.updatedAt)) current.set(item.id, item);
  }
  return [...current.values()].filter((it) =>
    hidden.get(it.id) !== it.revision && (!isAssistantItemExpired(it, now) || keep.has(it.id))).sort(compareAssistantItems);
}
