import { useEffect, useState } from "react";
import { Button } from "@heroui/react";
import { translate as t } from "../../kulo-i18n";
import { chatDeliveryLabel, type ChatViewItem, type PendingSubmissionBackup, type SubmissionState } from "./chat-submissions";
import { legacyInvitationCode } from "./reliable-outbox";

export const TRANSIENT_DELIVERY_DELAY_MS = 2000;
const isTransient = (state: SubmissionState | undefined, connected: boolean) => connected && (state === "queued" || state === "sending");
const hidden = (state: SubmissionState | undefined, createdAt: number | undefined, connected: boolean, now: number) =>
  isTransient(state, connected) && (createdAt !== undefined ? now - createdAt : 0) < TRANSIENT_DELIVERY_DELAY_MS;

export const visibleChatDeliveryLabel = (item: ChatViewItem, connected: boolean, now: number) => {
  const label = chatDeliveryLabel(item);
  return !label || hidden(item.clientSubmission?.state, item.createdAt, connected, now) ? undefined : label;
};

export const visibleTaskSubmissionStatus = (sub: PendingSubmissionBackup | undefined, connected: boolean, now: number) =>
  !sub || hidden(sub.state, sub.createdAt, connected, now) ? undefined
    : sub.state === "sending" ? t("发送中", "Sending") : sub.state === "queued" ? t("待发送", "Queued") : t("待确认", "Awaiting confirmation");

export function nextTransientDeliveryRevealMs(entries: readonly { state?: SubmissionState; createdAt?: number }[], connected: boolean, now: number): number | undefined {
  const rems = connected ? entries.filter((e) => isTransient(e.state, true) && e.createdAt !== undefined).map((e) => e.createdAt! + TRANSIENT_DELIVERY_DELAY_MS - now).filter((r) => r > 0) : [];
  return rems.length ? Math.min(...rems) : undefined;
}

export function useDeliveryStatusClock(entries: readonly { state?: SubmissionState; createdAt?: number }[], connected: boolean): number {
  const [, setTick] = useState(0);
  const now = Date.now();
  const delay = nextTransientDeliveryRevealMs(entries, connected, now);
  useEffect(() => {
    if (delay === undefined) return;
    const timer = window.setTimeout(() => setTick((v) => v + 1), delay);
    return () => window.clearTimeout(timer);
  }, [delay]);
  return now;
}

export function UserDeliveryStatus(p: {
  item: ChatViewItem; status?: string; backup?: PendingSubmissionBackup;
  outboxReady: boolean; editing: boolean; isLastPaused: boolean; resumingPaused: boolean; liveBusy: boolean;
  onRetry: (b: PendingSubmissionBackup) => void; onEdit: (b: PendingSubmissionBackup) => void; onResumePaused: () => void;
}) {
  if (!p.status) return null;
  const { state, errorCode } = p.item.clientSubmission ?? {};
  const name = p.item.text.trim().slice(0, 24) || p.item.attachments?.[0]?.name || t("附件消息", "Attachment message");
  const canRetry = Boolean(p.backup && state === "failed" && errorCode !== "request_intent_conflict" && errorCode !== legacyInvitationCode);
  return (
    <div className="flex max-w-full flex-wrap items-center justify-end gap-1.5 text-xs text-muted">
      <span className={state === "failed" ? "min-w-0 max-w-full break-words text-danger" : undefined} role={state === "failed" ? "alert" : "status"}>{p.status}</span>
      {canRetry && p.backup && <Button size="sm" variant="ghost" isDisabled={!p.outboxReady || p.editing} aria-label={t(`重试发送：${name}`, `Retry sending: ${name}`)} onPress={() => p.onRetry(p.backup!)}>{t("重试发送", "Retry sending")}</Button>}
      {p.backup && state === "failed" && <Button size="sm" variant="ghost" aria-label={t(`编辑未发送的消息：${name}`, `Edit unsent message: ${name}`)} onPress={() => p.onEdit(p.backup!)}>{t("编辑", "Edit")}</Button>}
      {p.item.delivery === "paused" && p.isLastPaused && <Button size="sm" variant="secondary" isPending={p.resumingPaused} isDisabled={!p.outboxReady || p.liveBusy || p.resumingPaused} onPress={p.onResumePaused}>{t("继续处理", "Resume")}</Button>}
    </div>
  );
}
