import { useRef, useState } from "react";
import { Button, Spinner } from "@heroui/react";
import type { TicketCardView } from "@kulo/protocol";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";

export type TicketAction = (ticketId: string) => Promise<void> | void;

export function usePendingTicketAction<K extends string>() {
  const busy = useRef(false);
  const [pending, setPending] = useState<K | null>(null);
  const [error, setError] = useState<string | null>(null);
  const exec = async (kind: K, fn: () => Promise<void> | void, fallbackError: string) => {
    if (busy.current) return;
    busy.current = true;
    setPending(kind);
    setError(null);
    try { await fn(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : fallbackError); }
    finally {
      busy.current = false;
      setPending(null);
    }
  };
  return { pending, error, exec };
}

export function TaskFailureActions(p: {
  ticket: Pick<TicketCardView, "id" | "title" | "cleanupPending">; connected?: boolean; canQueueActions?: boolean; onRetry: TicketAction; onIgnore: TicketAction;
}) {
  const { t } = useI18n();
  const canQueue = p.canQueueActions ?? p.connected ?? true;
  const { pending, error, exec } = usePendingTicketAction<"retry" | "ignore">();
  const items = [
    ["retry", "secondary", "refresh", t(`重试任务：${p.ticket.title}`, `Retry task: ${p.ticket.title}`), t("重试", "Retry"), Boolean(p.ticket.cleanupPending), () => p.onRetry(p.ticket.id), t("重试失败，请再试一次。", "Retry failed. Try again.")],
    ["ignore", "ghost", "close", t(`忽略任务：${p.ticket.title}`, `Dismiss task: ${p.ticket.title}`), t("忽略", "Dismiss"), false, () => p.onIgnore(p.ticket.id), t("忽略失败，请再试一次。", "Failed to dismiss. Try again.")],
  ] as const;

  return (
    <div className="kulo-task-failure-actions">
      <div className="kulo-task-action-buttons">
        {items.map(([k, variant, icon, aria, label, extra, fn, errMsg]) => (
          <Button key={k} size="sm" variant={variant} aria-label={aria} isDisabled={!canQueue || pending !== null || extra} isPending={pending === k} onPress={() => { if (canQueue && !extra) void exec(k, fn, errMsg); }}>
            {pending === k ? <Spinner size="sm" color="current" /> : <KuloIcon name={icon} size={15} />}
            {label}
          </Button>
        ))}
      </div>
      {error && <p className="kulo-task-action-error" role="alert">{error}</p>}
    </div>
  );
}
