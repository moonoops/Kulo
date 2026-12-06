import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Button, Popover, Spinner } from "@heroui/react";
import { isConversationModel, isPrivateLocalModelEndpoint } from "@kulo/protocol";
import type * as P from "@kulo/protocol";
import { useI18n, translate as t } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { providerCatalog } from "../../kulo-api-rest";
import { newDeliveryId } from "../chat/reliable-intents";
import { usePendingTicketAction, type TicketAction } from "./task-failure-actions";
import { isTicketQuotaPaused, isTicketRunHealthStuck } from "./task-model";

export interface ResumeModelOption {
  key: string; provider?: string; modelId: string; label: string; providerLabel?: string;
  exhausted: boolean; current: boolean; isLocal?: boolean; disabled: boolean; disabledReason?: string;
}
export type ResumeOverrideTicket = Pick<P.TicketCardView, "id" | "title" | "status" | "waiting" | "quotaPause" | "runHealthStuck" | "externalAgentKind" | "externalClientId" | "externalModelId" | "providerOverride" | "modelOverride" | "cleanupPending" | "envId">;
export type TicketResumeOverrideAction = (ticketId: string, body: P.TicketResumeOverrideRequest) => Promise<void> | void;

interface ResumeScopeProps {
  ticket: ResumeOverrideTicket; providers?: readonly P.ProviderCatalogItem[]; externalClients?: Readonly<Record<string, P.ExternalClientConnection>>;
  defaultProvider?: string; defaultModel?: string; canQueueActions?: boolean; onResumeOverride: TicketResumeOverrideAction;
}

export function buildSameEngineResumeOptions(input: {
  ticket: Pick<P.TicketCardView, "externalAgentKind" | "externalClientId" | "externalModelId" | "providerOverride" | "modelOverride" | "quotaPause" | "envId">;
  providers?: readonly P.ProviderCatalogItem[]; externalClients?: Readonly<Record<string, P.ExternalClientConnection>>;
  defaultProvider?: string; defaultModel?: string;
}): ResumeModelOption[] {
  const { ticket: tk, providers = [], externalClients, defaultProvider, defaultModel } = input;
  const isCap = tk.quotaPause?.kind === "usage_cap";
  const seen = new Set<string>();
  const out: ResumeModelOption[] = [];

  const push = (provId: string, provLabel: string, rawId: string, name: string | undefined, ex: boolean, cur: boolean, blocked: boolean, capReason: string, isLocal?: boolean) => {
    const id = rawId.trim();
    const key = `${provId}::${id}`;
    if (!id || seen.has(key)) return;
    seen.add(key);
    const reason = blocked ? capReason : ex ? t("额度已耗尽", "Quota exhausted") : undefined;
    out.push({ key, provider: provId, modelId: id, label: name?.trim() || id, providerLabel: provLabel, exhausted: ex, current: cur, ...(isLocal !== undefined ? { isLocal } : {}), disabled: ex || blocked, ...(reason ? { disabledReason: reason } : {}) });
  };

  if (tk.externalAgentKind) {
    const target = tk.externalClientId ?? tk.quotaPause?.externalClientId;
    const all = Object.values(externalClients ?? {});
    const c = (target ? externalClients?.[target] : undefined)
      ?? all.find((x) => x.kind === tk.externalAgentKind && (!tk.envId || x.envId === tk.envId))
      ?? all.find((x) => x.kind === tk.externalAgentKind);
    if (!c) return [];
    const exId = tk.quotaPause?.modelId ?? tk.externalModelId ?? tk.modelOverride;
    const curId = tk.externalModelId ?? tk.modelOverride;
    const reason = t("用量上限保护中", "Usage cap active");
    for (const m of c.models) {
      const id = m.id.trim();
      push(c.id, c.label?.trim() || c.kind, id, m.name, Boolean(tk.quotaPause && exId === id), curId === id, isCap, reason);
    }
    return out;
  }

  const exProv = tk.quotaPause?.provider ?? tk.providerOverride ?? defaultProvider;
  const exModel = tk.quotaPause?.modelId ?? tk.modelOverride ?? defaultModel;
  const curProv = tk.providerOverride ?? defaultProvider;
  const curModel = tk.modelOverride ?? defaultModel;
  const reason = t("用量上限保护（可选本机模型）", "Usage cap active (local models allowed)");

  for (const p of providers) {
    const local = Boolean(p.baseUrl && isPrivateLocalModelEndpoint(p.baseUrl));
    if (!p.authenticated && !local && !p.configuredModels?.length && p.id !== curProv && p.id !== exProv) continue;
    for (const m of p.configuredModels?.length ? [...p.configuredModels, ...p.models] : p.models) {
      const id = m.id.trim();
      if (!id || !isConversationModel(m)) continue;
      push(p.id, p.name?.trim() || p.id, id, m.name, Boolean(tk.quotaPause && exModel === id && (!exProv || exProv === p.id)), Boolean(curModel === id && (!curProv || curProv === p.id)), isCap && !local, reason, local);
    }
  }
  return out;
}

export function QuotaResumePopover(p: ResumeScopeProps & { mode: "quota" | "stuck"; isDisabled?: boolean }) {
  const { t } = useI18n();
  const canQueue = p.canQueueActions ?? true;
  const snap = useSyncExternalStore(providerCatalog.subscribe, providerCatalog.getSnapshot, providerCatalog.getSnapshot);
  const [open, setOpen] = useState(false);
  const [subKey, setSubKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(false);

  useEffect(() => { if (open && !p.providers && !p.ticket.externalAgentKind) void providerCatalog.ensure(); }, [open, p.providers, p.ticket.externalAgentKind]);
  const provs = p.providers ?? snap.providers;
  const options = useMemo(() => buildSameEngineResumeOptions({ ticket: p.ticket, providers: provs, externalClients: p.externalClients, defaultProvider: p.defaultProvider, defaultModel: p.defaultModel }), [p.ticket, provs, p.externalClients, p.defaultProvider, p.defaultModel]);
  const stuck = p.mode === "stuck";
  const heading = stuck ? t("选择更强模型继续", "Choose a stronger model") : t("选择同引擎模型继续", "Choose a same-engine model");

  const onOpenChange = (next: boolean) => {
    if (busy.current) return;
    setOpen(next);
    if (next) setError(null);
  };

  const select = async (opt: ResumeModelOption) => {
    if (opt.disabled || busy.current || !canQueue) return;
    busy.current = true;
    setSubKey(opt.key);
    setError(null);
    try {
      await p.onResumeOverride(p.ticket.id, { commandId: newDeliveryId(`resume:${p.ticket.id}:${opt.modelId}`), ...(p.ticket.externalAgentKind ? {} : opt.provider ? { provider: opt.provider } : {}), modelId: opt.modelId });
      setOpen(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("切换模型恢复失败，请重试。", "Failed to switch model and resume. Try again."));
    } finally {
      busy.current = false;
      setSubKey(null);
    }
  };

  return (
    <Popover isOpen={open} onOpenChange={onOpenChange}>
      <Button size="sm" variant="secondary" aria-label={stuck ? t(`换更强模型继续：${p.ticket.title}`, `Switch to stronger model: ${p.ticket.title}`) : t(`换模型继续：${p.ticket.title}`, `Switch model and continue: ${p.ticket.title}`)} isDisabled={Boolean(p.isDisabled) || !canQueue || Boolean(p.ticket.cleanupPending) || subKey !== null} isPending={subKey !== null}>
        {subKey !== null ? <Spinner size="sm" color="current" /> : <KuloIcon name="sliders" size={14} />}
        {stuck ? t("换更强模型继续", "Switch to stronger model") : t("换模型继续", "Switch model")}
      </Button>
      <Popover.Content placement="bottom start" className="w-72 max-w-[calc(100vw-24px)] p-0">
        <Popover.Dialog className="flex flex-col gap-2 p-3" aria-label={heading}>
          <Popover.Heading>{heading}</Popover.Heading>
          {p.ticket.quotaPause?.kind === "usage_cap" && <p className="text-xs text-muted">{t("当前处于用量上限保护，仅可切换本机模型，或放宽预算后重试。", "Usage cap is active. Switch to a local model or raise your cap before retrying.")}</p>}
          {error && <p className="break-words text-xs text-danger" role="alert">{error}</p>}
          {options.length === 0 ? (
            <p className="py-2 text-xs text-muted">
              {p.ticket.externalAgentKind ? t("当前外部客户端暂无其他可选模型，可直接重试。", "No alternate models available for this client. Retry directly.")
                : snap.refreshing ? t("正在加载可用模型…", "Loading available models…") : t("暂无可切换的同引擎内置模型。", "No alternate built-in models available.")}
            </p>
          ) : (
            <div className="scrollbar flex max-h-60 flex-col gap-1 overflow-y-auto" role="group" aria-label={t("可选模型列表", "Available models")}>
              {options.map((opt) => (
                <Button key={opt.key} size="sm" variant="ghost" className="w-full min-w-0 justify-between text-left" isDisabled={opt.disabled || subKey !== null} isPending={subKey === opt.key} onPress={() => void select(opt)}>
                  <span className="flex min-w-0 flex-1 flex-col items-start">
                    <span className="w-full truncate text-xs font-medium">{opt.label}</span>
                    {(opt.disabledReason || opt.providerLabel) && <span className="w-full truncate text-xs text-muted">{opt.disabledReason ?? (opt.current ? `${opt.providerLabel} · ${t("当前", "Current")}` : opt.providerLabel)}</span>}
                  </span>
                </Button>
              ))}
            </div>
          )}
        </Popover.Dialog>
      </Popover.Content>
    </Popover>
  );
}

export function TaskQuotaActions(p: ResumeScopeProps & { onStop?: TicketAction }) {
  const { t } = useI18n();
  const canQueue = p.canQueueActions ?? true;
  const { pending, error, exec } = usePendingTicketAction<"retry" | "stop">();
  const isQuota = isTicketQuotaPaused(p.ticket);
  if (!isQuota && !isTicketRunHealthStuck(p.ticket)) return null;

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <QuotaResumePopover {...p} mode={isQuota ? "quota" : "stuck"} canQueueActions={canQueue} isDisabled={pending !== null} />
        {isQuota && (
          <Button size="sm" variant="secondary" aria-label={t(`重试任务：${p.ticket.title}`, `Retry task: ${p.ticket.title}`)} isDisabled={!canQueue || pending !== null || Boolean(p.ticket.cleanupPending)} isPending={pending === "retry"} onPress={() => { if (canQueue && !p.ticket.cleanupPending) void exec("retry", () => p.onResumeOverride(p.ticket.id, { commandId: newDeliveryId(`quota-retry:${p.ticket.id}`) }), t("重试失败，请再试一次。", "Retry failed. Try again.")); }}>
            {pending === "retry" ? <Spinner size="sm" color="current" /> : <KuloIcon name="refresh" size={14} />}
            {t("重试", "Retry")}
          </Button>
        )}
        {isQuota && p.onStop && (
          <Button size="sm" variant="ghost" aria-label={t(`停止任务：${p.ticket.title}`, `Stop task: ${p.ticket.title}`)} isDisabled={!canQueue || pending !== null} isPending={pending === "stop"} onPress={() => { if (canQueue && p.onStop) void exec("stop", () => p.onStop!(p.ticket.id), t("停止任务失败，请重试。", "Failed to stop task. Try again.")); }}>
            {pending === "stop" ? <Spinner size="sm" color="current" /> : <KuloIcon name="stop" size={14} />}
            {t("停止", "Stop")}
          </Button>
        )}
      </div>
      {error && <p className="kulo-task-action-error" role="alert">{error}</p>}
    </div>
  );
}
