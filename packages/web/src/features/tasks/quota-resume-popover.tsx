import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { Button, Popover, Spinner, Tooltip } from "@heroui/react";
import { externalClientDisplayName, isConversationModel, isPrivateLocalModelEndpoint } from "@kulo/protocol";
import type * as P from "@kulo/protocol";
import { providerCatalog } from "../../kulo-api-rest";
import { translate as t, useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import type { KuloIconName } from "../../kulo-icons";
import { useAsyncAction, usePolling } from "../../lib/async-hooks";
import { newDeliveryId } from "../chat/reliable-outbox";
import { distinctLabels } from "../settings/option-labels";
import { isTicketQuotaPaused, isTicketRunHealthStuck, labelFor } from "./task-model";

type Fn = () => Promise<void> | void;
export type TicketAction = (ticketId: string) => Promise<void> | void;
type ActionBtn<K extends string> = readonly [K, "secondary" | "ghost", KuloIconName, string, string, Fn, string, boolean?];
type TkView = Partial<P.TicketCardView> & Pick<P.TicketCardView, "id" | "title" | "status">;
export type TicketResumeOverrideAction = (ticketId: string, body: P.TicketResumeOverrideRequest) => Promise<void> | void;
export interface ResumeModelScope {
  providers?: readonly P.ProviderCatalogItem[];
  externalClients?: Readonly<Record<string, P.ExternalClientConnection>>;
  envs?: readonly Pick<P.EnvNodeDescriptor, "id" | "name">[];
  defaultProvider?: string;
  defaultModel?: string;
}
type ScopeProps = ResumeModelScope & { ticket: TkView; canQueueActions?: boolean; onResumeOverride: TicketResumeOverrideAction };
const MUTED = "text-xs text-muted";

export function useTaskClock(): number {
  const [now, setNow] = useState(Date.now);
  usePolling(() => setNow(Date.now()), 15_000);
  return now;
}

export const BusyIcon = ({ busy, name, size = 15 }: { busy?: boolean; name: KuloIconName; size?: number }) =>
  busy ? <Spinner size="sm" color="current" /> : <KuloIcon name={name} size={size} />;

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

const retryBtn = (tk: Pick<P.TicketCardView, "title" | "cleanupPending">, fn: Fn): ActionBtn<"retry"> => [
  "retry", "secondary", "refresh", labelFor("重试任务：", "Retry task: ", tk.title),
  t("重试", "Retry"), fn, t("重试失败，请再试一次。", "Retry failed. Try again."), Boolean(tk.cleanupPending),
];

function usePendingTicketAction<K extends string>() {
  const [pending, setPending] = useState<K | null>(null);
  const { run: exec, error, clearError } = useAsyncAction(async (k: K, fn: Fn, fb: string) => {
    setPending(k);
    try {
      await fn();
    } catch (e) {
      throw e instanceof Error ? e : new Error(fb);
    } finally {
      setPending(null);
    }
  });
  return { pending, error, clearError, exec };
}

function ActionButtons<K extends string>({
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
          <Button
            key={k} size="sm" variant={v} aria-label={aria}
            isDisabled={!canQueue || pending !== null || dis} isPending={pending === k}
            onPress={() => void (canQueue && !dis && exec(k, fn, fb))}
          >
            <BusyIcon busy={pending === k} name={icon} size={iconSize} />{label}
          </Button>
        ))}
      </div>
      {error && <p className="kulo-task-action-error" role="alert">{error}</p>}
    </div>
  );
}

export function TaskFailureActions({ ticket: tk, connected, canQueueActions, onRetry, onIgnore, className }: {
  ticket: Pick<P.TicketCardView, "id" | "title" | "cleanupPending">;
  connected?: boolean; canQueueActions?: boolean; onRetry: TicketAction; onIgnore: TicketAction; className?: string;
}) {
  const { t: tr } = useI18n();
  const items: ActionBtn<"retry" | "ignore">[] = [
    retryBtn(tk, () => onRetry(tk.id)),
    ["ignore", "ghost", "close", labelFor("忽略任务：", "Dismiss task: ", tk.title), tr("忽略", "Dismiss"), () => onIgnore(tk.id), tr("忽略失败，请再试一次。", "Failed to dismiss. Try again.")],
  ];
  return <ActionButtons items={items} canQueue={canQueueActions ?? connected ?? true} cls={`flex min-w-0 flex-col gap-2${className ? ` ${className}` : ""}`} />;
}

export function buildSameEngineResumeOptions({ ticket: tk, providers = [], externalClients: ext, envs = [], defaultProvider: defP, defaultModel: defM }: ResumeModelScope & { ticket: Partial<P.TicketCardView> }) {
  if (tk.requestedModelId) return [];
  const { quotaPause: qp, externalAgentKind: kind } = tk;
  const isCap = qp?.kind === "usage_cap";
  const seen = new Set<string>();
  const pick = (pid: string, pLbl: string, ms: readonly { id: string; name?: string }[], blk: boolean, cap: string, exId?: string, curId?: string) => {
    // Configured models take precedence over the same ID in the discovered catalog.
    const unique = ms.filter((m) => {
      const id = m.id.trim();
      const key = `${pid}::${id}`;
      if (!id || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    const labels = distinctLabels(unique, (m) => m.name ?? "", (m) => m.id.trim());
    return Array.from(labels, ([id, label]) => {
      const exhausted = id === exId;
      return {
        key: `${pid}::${id}`, provider: pid, modelId: id, label, pLbl, exhausted,
        current: id === curId, disabled: exhausted || blk,
        reason: blk ? cap : exhausted ? t("额度已耗尽", "Quota exhausted") : undefined,
      };
    });
  };
  if (kind) {
    const cid = tk.externalClientId ?? qp?.externalClientId;
    // Older cards may lack a client ID. Only an unambiguous match can supply the catalog.
    const matches = Object.entries(ext ?? {}).filter(([id, c]) => id === c.id && c.kind === kind &&
      (cid ? id === cid : !tk.envId || c.envId === tk.envId));
    if (matches.length !== 1) return [];
    const c = matches[0]![1];
    const curId = tk.externalModelId;
    const device = distinctLabels(envs, (e) => e.name, (e) => e.id).get(c.envId) ?? c.envId;
    const source = `${c.label?.trim() || externalClientDisplayName(c)} · ${device}`;
    return pick(c.id, source, c.models, isCap, t("用量上限保护中", "Usage cap active"), qp ? qp.modelId ?? curId : undefined, curId);
  }
  const providerLabels = distinctLabels(providers, (p) => p.name, (p) => p.id);
  const curP = tk.providerOverride ?? defP;
  const curM = tk.modelOverride ?? defM;
  const exP = qp?.provider ?? curP;
  const exM = qp?.modelId ?? curM;
  const cap = t("用量上限保护（可选本机模型）", "Usage cap active (local models allowed)");
  return providers.flatMap((p) => {
    const loc = Boolean(p.baseUrl && isPrivateLocalModelEndpoint(p.baseUrl));
    if (!p.authenticated && !loc && !p.configuredModels?.length && p.id !== curP && p.id !== exP) return [];
    const ms = (p.configuredModels?.length ? [...p.configuredModels, ...p.models] : p.models).filter(isConversationModel);
    return pick(p.id, providerLabels.get(p.id)!, ms, isCap && !loc, cap, qp && (!exP || exP === p.id) ? exM : undefined, !curP || curP === p.id ? curM : undefined);
  });
}

export function QuotaResumePopover(p: ScopeProps & { mode: "quota" | "stuck"; isDisabled?: boolean }) {
  const { t: tr } = useI18n();
  const { ticket: tk, canQueueActions: canQ = true } = p;
  const ext = Boolean(tk.externalAgentKind);
  const { subscribe, getSnapshot } = providerCatalog;
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const [open, setOpen] = useState(false);
  const { pending, error, clearError, exec } = usePendingTicketAction<string>();
  const busy = pending !== null;
  useEffect(() => void (open && !p.providers && !ext && providerCatalog.ensure()), [open, p.providers, ext]);
  const provs = p.providers ?? snap.providers;
  const opts = useMemo(() => buildSameEngineResumeOptions({ ...p, providers: provs }), [tk, provs, p.externalClients, p.envs, p.defaultProvider, p.defaultModel]);
  if (tk.requestedModelId) return null;
  const stuck = p.mode === "stuck";
  const lbl = stuck ? tr("换更强模型继续", "Switch to stronger model") : tr("换模型继续", "Switch model");
  const hdr = stuck ? tr("选择更强模型继续", "Choose a stronger model") : tr("选择同引擎模型继续", "Choose a same-engine model");
  const select = (o: (typeof opts)[number]) => {
    if (o.disabled || !canQ) return;
    void exec(o.key, async () => {
      await p.onResumeOverride(tk.id, {
        commandId: newDeliveryId(`resume:${tk.id}:${o.modelId}`),
        provider: o.provider,
        modelId: o.modelId,
      });
      setOpen(false);
    }, tr("切换模型恢复失败，请重试。", "Failed to switch model and resume. Try again."));
  };
  const list = opts.length === 0 ? (
    <p className={`py-2 ${MUTED}`}>
      {ext ? tr("当前外部客户端暂无其他可选模型，可直接重试。", "No alternate models available for this client. Retry directly.")
        : snap.refreshing ? tr("正在加载可用模型…", "Loading available models…") : tr("暂无可切换的同引擎内置模型。", "No alternate built-in models available.")}
    </p>
  ) : (
    <div className="scrollbar flex max-h-60 flex-col gap-1 overflow-y-auto" role="group" aria-label={tr("可选模型列表", "Available models")}>
      {opts.map((o) => {
        const sub = [o.pLbl, o.reason ?? (o.current && tr("当前", "Current"))].filter(Boolean).join(" · ");
        return (
          <Button
            key={o.key} size="sm" variant="ghost" className="h-auto w-full min-w-0 justify-between py-1 text-left"
            isDisabled={o.disabled || busy} isPending={pending === o.key} onPress={() => select(o)}
          >
            <span className="flex min-w-0 flex-1 flex-col items-start whitespace-normal break-words">
              <span className="w-full font-medium">{o.label}</span>
              <span className="w-full text-xs text-muted">{sub}</span>
            </span>
          </Button>
        );
      })}
    </div>
  );
  return (
    <Popover isOpen={open} onOpenChange={(next) => {
      if (busy) return;
      setOpen(next);
      if (next) clearError();
    }}>
      <Button
        size="sm" variant="secondary" isPending={busy} isDisabled={Boolean(p.isDisabled || !canQ || tk.cleanupPending || busy)}
        aria-label={stuck ? `${lbl}${tr("：", ": ")}${tk.title}` : labelFor("换模型继续：", "Switch model and continue: ", tk.title)}
      >
        <BusyIcon busy={busy} name="sliders" size={14} />{lbl}
      </Button>
      <Popover.Content placement="bottom start" className="w-72 max-w-[calc(100vw-24px)] p-0">
        <Popover.Dialog className="flex flex-col gap-2 p-3" aria-label={hdr}>
          <Popover.Heading>{hdr}</Popover.Heading>
          {tk.quotaPause?.kind === "usage_cap" && (
            <p className={MUTED}>{tr("当前处于用量上限保护，仅可切换本机模型，或放宽预算后重试。", "Usage cap is active. Switch to a local model or raise your cap before retrying.")}</p>
          )}
          {error && <p className="break-words text-xs text-danger" role="alert">{error}</p>}
          {list}
        </Popover.Dialog>
      </Popover.Content>
    </Popover>
  );
}

export function TaskQuotaActions(p: ScopeProps & { onStop?: TicketAction; className?: string }) {
  const { t: tr } = useI18n();
  const { ticket: tk, canQueueActions: canQ = true } = p;
  const quota = isTicketQuotaPaused(tk);
  if (!quota && !isTicketRunHealthStuck(tk)) return null;
  const items: ActionBtn<"retry" | "stop">[] = quota || tk.requestedModelId ? [
    retryBtn(tk, () => p.onResumeOverride(tk.id, { commandId: newDeliveryId(`quota-retry:${tk.id}`) })),
    ...(p.onStop ? [["stop", "ghost", "stop", labelFor("停止任务：", "Stop task: ", tk.title), tr("停止", "Stop"), () => p.onStop!(tk.id), tr("停止任务失败，请重试。", "Failed to stop task. Try again.")] as const] : []),
  ] : [];
  return (
    <ActionButtons
      items={items} canQueue={canQ} iconSize={14}
      cls={`flex flex-col gap-1.5${p.className ? ` ${p.className}` : ""}`} rowCls="flex flex-wrap items-center gap-1.5"
      prefix={tk.requestedModelId ? undefined : (busy) => <QuotaResumePopover {...p} mode={quota ? "quota" : "stuck"} canQueueActions={canQ} isDisabled={busy} />}
    />
  );
}
