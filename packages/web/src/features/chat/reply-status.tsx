import { Button } from "@heroui/react";
import { useState } from "react";
import { formatReplyHandoff, isReplyFailureNotice, type ChatDisplayItem, type ClientToHubMessage } from "@kulo/protocol";
import { useI18n } from "../../kulo-i18n";
import { useClipboardCopy } from "./message-motion";

export type RetryOf = NonNullable<Extract<ClientToHubMessage, { type: "chat.retry" }>["retryOf"]>;
export function recoveryTarget(item: ChatDisplayItem, visible: ReadonlyMap<number, ChatDisplayItem>): RetryOf | undefined {
  if (item.meta?.retryable !== true || !isReplyFailureNotice(item)) return;
  // Only a built-in failure can own a historical retryOf. The ACP live
  // turn has its own recovery rules, even if stale cache fields coexist.
  if (item.meta.path === "acp" || (typeof item.meta.failureReason === "string" && item.meta.failureReason.startsWith("main_brain_"))) return;
  const { sourceMessageId, failureTaskId } = item.meta;
  if (!visible.has(sourceMessageId) ||
    typeof failureTaskId !== "number" || !Number.isSafeInteger(failureTaskId) || failureTaskId <= 0) return;
  return { sourceMessageId, failureTaskId };
}

export function UnconfirmedReply({ name }: { name?: string }) {
  const { t } = useI18n();
  return (
    <div role="status" className="max-w-full break-words text-xs text-muted">
      {name && `${name} · `}{t("连接中断，回复状态待核实", "Connection lost. Reply status unconfirmed.")}
    </div>
  );
}

function CopyHandoff({ notice }: { notice: ChatDisplayItem }) {
  const { t, language } = useI18n();
  const [manual, setManual] = useState<string>();
  const { copied, copy } = useClipboardCopy(setManual);
  const content = () => formatReplyHandoff(notice, language);
  return <>
    <Button type="button" size="sm" variant="ghost" className="kulo-message-action" onPress={() => {
      const text = content();
      if (!text) return;
      setManual(undefined);
      copy(text);
    }}>{copied ? t("已复制", "Copied") : t("复制排查说明", "Copy troubleshooting notes")}</Button>
    {manual && <div role="status" className="w-full text-start">
      {manual}
      <pre className="select-text whitespace-pre-wrap">{content()}</pre>
    </div>}
  </>;
}

export function ReplySourceAction({ sourceMessageId, onNavigateReply, onResume, notice }: {
  sourceMessageId?: unknown; onNavigateReply?: (id: number) => void;
  onResume?: () => void;
  notice?: ChatDisplayItem;
}) {
  const { t } = useI18n();
  const original = onNavigateReply && typeof sourceMessageId === "number" && Number.isSafeInteger(sourceMessageId) && sourceMessageId > 0;
  const copy = notice && isReplyFailureNotice(notice);
  if (!original && !copy && !onResume) return null;
  return (
    <div className="kulo-message-actions justify-center">
      {original && <Button type="button" size="sm" variant="ghost" className="kulo-message-action"
        onPress={() => onNavigateReply(sourceMessageId)}>{t("查看原消息", "View original")}</Button>}
      {onResume && <Button type="button" size="sm" variant="ghost" className="kulo-message-action"
        onPress={onResume}>{t("继续回答", "Continue reply")}</Button>}
      {copy && <CopyHandoff notice={notice} />}
    </div>
  );
}
