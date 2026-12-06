import { useState, type ReactNode } from "react";
import { Button, Spinner, Tooltip } from "@heroui/react";
import type { TicketCardView } from "@kulo/protocol";
import { translate, useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import type { KuloIconName } from "../../kulo-icons";
import { useAsyncAction } from "../../lib/async-hooks";
import { labelFor } from "./task-model";

type Fn = () => Promise<void> | void;
export type TicketAction = (ticketId: string) => Promise<void> | void;
export type ActionBtn<K extends string> = readonly [K, "secondary" | "ghost", KuloIconName, string, string, Fn, string, boolean?];
export const BusyIcon = ({ busy, name, size = 15 }: { busy?: boolean; name: KuloIconName; size?: number }) =>
  busy ? <Spinner size="sm" color="current" /> : <KuloIcon name={name} size={size} />;
export const retryBtn = (tk: Pick<TicketCardView, "title" | "cleanupPending">, fn: Fn): ActionBtn<"retry"> =>
  ["retry", "secondary", "refresh", labelFor("重试任务：", "Retry task: ", tk.title), translate("重试", "Retry"), fn, translate("重试失败，请再试一次。", "Retry failed. Try again."), Boolean(tk.cleanupPending)];

export const TipIconButton = (p: {
  tip: string; label: string; icon: KuloIconName; size?: number; cls?: string;
  pos?: "top" | "bottom"; dis?: boolean; pend?: boolean; onPress: () => void;
}) => (
  <Tooltip delay={350}>
    <Button isIconOnly size="sm" variant="ghost" className={p.cls} aria-label={p.label} isDisabled={p.dis} isPending={p.pend} onPress={p.onPress}>
      <BusyIcon busy={p.pend} name={p.icon} size={p.size ?? 16} />
    </Button>
    <Tooltip.Content placement={p.pos ?? "top"}>{p.tip}</Tooltip.Content>
  </Tooltip>
);

export function usePendingTicketAction<K extends string>() {
  const [pending, setPending] = useState<K | null>(null);
  const { run: exec, error, clearError } = useAsyncAction(async (k: K, fn: Fn, fb: string) => {
    setPending(k);
    try { await fn(); }
    catch (e) { throw e instanceof Error ? e : new Error(fb); }
    finally { setPending(null); }
  });
  return { pending, error, clearError, exec };
}

export function ActionButtons<K extends string>({
  items, canQueue, prefix, iconSize, cls = "flex min-w-0 flex-col gap-2", rowCls = "kulo-task-action-buttons",
}: {
  items: readonly ActionBtn<K>[]; canQueue: boolean; prefix?: (busy: boolean) => ReactNode;
  iconSize?: number; cls?: string; rowCls?: string;
}) {
  const { pending, error, exec } = usePendingTicketAction<K>();
  return (
    <div className={cls}>
      <div className={rowCls}>
        {prefix?.(pending !== null)}
        {items.map(([k, v, icon, aria, label, fn, fb, dis]) => (
          <Button key={k} size="sm" variant={v} aria-label={aria} isDisabled={!canQueue || pending !== null || dis} isPending={pending === k} onPress={() => { if (canQueue && !dis) void exec(k, fn, fb); }}>
            <BusyIcon busy={pending === k} name={icon} size={iconSize} />{label}
          </Button>
        ))}
      </div>
      {error && <p className="kulo-task-action-error" role="alert">{error}</p>}
    </div>
  );
}

export function TaskFailureActions({ ticket: tk, connected, canQueueActions, onRetry, onIgnore, className }: {
  ticket: Pick<TicketCardView, "id" | "title" | "cleanupPending">;
  connected?: boolean; canQueueActions?: boolean; onRetry: TicketAction; onIgnore: TicketAction; className?: string;
}) {
  const { t } = useI18n();
  const items: ActionBtn<"retry" | "ignore">[] = [
    retryBtn(tk, () => onRetry(tk.id)),
    ["ignore", "ghost", "close", labelFor("忽略任务：", "Dismiss task: ", tk.title), t("忽略", "Dismiss"), () => onIgnore(tk.id), t("忽略失败，请再试一次。", "Failed to dismiss. Try again.")],
  ];
  return <ActionButtons items={items} canQueue={canQueueActions ?? connected ?? true} cls={`flex min-w-0 flex-col gap-2${className ? ` ${className}` : ""}`} />;
}
