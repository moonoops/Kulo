import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Button, Popover } from "@heroui/react";
import { isConversationModel, isPrivateLocalModelEndpoint } from "@kulo/protocol";
import type * as P from "@kulo/protocol";
import { useI18n, translate as t } from "../../kulo-i18n";
import { providerCatalog } from "../../kulo-api-rest";
import { newDeliveryId } from "../chat/reliable-intents";
import { ActionButtons, BusyIcon, retryBtn, usePendingTicketAction, type ActionBtn, type TicketAction } from "./task-failure-actions";
import { isTicketQuotaPaused, isTicketRunHealthStuck, labelFor } from "./task-model";

type TkView = Partial<P.TicketCardView> & Pick<P.TicketCardView, "id" | "title" | "status">;
export type TicketResumeOverrideAction = (ticketId: string, body: P.TicketResumeOverrideRequest) => Promise<void> | void;
export interface ResumeModelScope {
  providers?: readonly P.ProviderCatalogItem[]; externalClients?: Readonly<Record<string, P.ExternalClientConnection>>;
  defaultProvider?: string; defaultModel?: string;
}
type ScopeProps = ResumeModelScope & { ticket: TkView; canQueueActions?: boolean; onResumeOverride: TicketResumeOverrideAction };
const MUTED = "text-xs text-muted";

export function buildSameEngineResumeOptions({ ticket: tk, providers = [], externalClients: ext, defaultProvider: defP, defaultModel: defM }: ResumeModelScope & { ticket: Partial<P.TicketCardView> }) {
  const { quotaPause: qp, externalAgentKind: kind } = tk;
  const isCap = qp?.kind === "usage_cap";
  const seen = new Set<string>();
  const pick = (pid: string, pLbl: string, ms: readonly { id: string; name?: string }[], blk: boolean, cap: string, exId?: string, curId?: string) =>
    ms.flatMap((m) => {
      const id = m.id.trim();
      const key = `${pid}::${id}`;
      if (!id || seen.has(key)) return [];
      seen.add(key);
      const exhausted = id === exId;
      return [{ key, provider: pid, modelId: id, label: m.name?.trim() || id, pLbl, exhausted, current: id === curId, disabled: exhausted || blk, reason: blk ? cap : exhausted ? t("额度已耗尽", "Quota exhausted") : undefined }];
    });
  if (kind) {
    const cid = tk.externalClientId ?? qp?.externalClientId;
    const byKind = Object.values(ext ?? {}).filter((x) => x.kind === kind);
    const c = (cid && ext?.[cid]) || byKind.find((x) => !tk.envId || x.envId === tk.envId) || byKind[0];
    const curId = tk.externalModelId ?? tk.modelOverride;
    return c ? pick(c.id, c.label?.trim() || c.kind, c.models, isCap, t("用量上限保护中", "Usage cap active"), qp ? qp.modelId ?? curId : undefined, curId) : [];
  }
  const curP = tk.providerOverride ?? defP;
  const curM = tk.modelOverride ?? defM;
  const exP = qp?.provider ?? curP;
  const exM = qp?.modelId ?? curM;
  const cap = t("用量上限保护（可选本机模型）", "Usage cap active (local models allowed)");
  return providers.flatMap((p) => {
    const loc = Boolean(p.baseUrl && isPrivateLocalModelEndpoint(p.baseUrl));
    if (!p.authenticated && !loc && !p.configuredModels?.length && p.id !== curP && p.id !== exP) return [];
    const ms = (p.configuredModels?.length ? [...p.configuredModels, ...p.models] : p.models).filter(isConversationModel);
    return pick(p.id, p.name?.trim() || p.id, ms, isCap && !loc, cap, qp && (!exP || exP === p.id) ? exM : undefined, !curP || curP === p.id ? curM : undefined);
  });
}

export function QuotaResumePopover(p: ScopeProps & { mode: "quota" | "stuck"; isDisabled?: boolean }) {
  const { t } = useI18n();
  const { ticket: tk, canQueueActions: canQ = true } = p;
  const ext = Boolean(tk.externalAgentKind);
  const { subscribe, getSnapshot } = providerCatalog;
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const [open, setOpen] = useState(false);
  const { pending, error, clearError, exec } = usePendingTicketAction<string>();
  const busy = pending !== null;
  useEffect(() => { if (open && !p.providers && !ext) void providerCatalog.ensure(); }, [open, p.providers, ext]);
  const provs = p.providers ?? snap.providers;
  const opts = useMemo(() => buildSameEngineResumeOptions({ ...p, providers: provs }), [tk, provs, p.externalClients, p.defaultProvider, p.defaultModel]);
  const stuck = p.mode === "stuck";
  const lbl = stuck ? t("换更强模型继续", "Switch to stronger model") : t("换模型继续", "Switch model");
  const hdr = stuck ? t("选择更强模型继续", "Choose a stronger model") : t("选择同引擎模型继续", "Choose a same-engine model");
  const select = (o: (typeof opts)[number]) => {
    if (o.disabled || !canQ) return;
    void exec(o.key, async () => {
      await p.onResumeOverride(tk.id, { commandId: newDeliveryId(`resume:${tk.id}:${o.modelId}`), ...(!ext && { provider: o.provider }), modelId: o.modelId });
      setOpen(false);
    }, t("切换模型恢复失败，请重试。", "Failed to switch model and resume. Try again."));
  };
  const list = opts.length === 0 ? (
    <p className={`py-2 ${MUTED}`}>
      {ext ? t("当前外部客户端暂无其他可选模型，可直接重试。", "No alternate models available for this client. Retry directly.")
        : snap.refreshing ? t("正在加载可用模型…", "Loading available models…") : t("暂无可切换的同引擎内置模型。", "No alternate built-in models available.")}
    </p>
  ) : (
    <div className="scrollbar flex max-h-60 flex-col gap-1 overflow-y-auto" role="group" aria-label={t("可选模型列表", "Available models")}>
      {opts.map((o) => {
        const sub = o.reason ?? (o.current ? `${o.pLbl} · ${t("当前", "Current")}` : o.pLbl);
        return (
          <Button key={o.key} size="sm" variant="ghost" className="w-full min-w-0 justify-between text-left" isDisabled={o.disabled || busy} isPending={pending === o.key} onPress={() => select(o)}>
            <span className="flex min-w-0 flex-1 flex-col items-start text-xs">
              <span className="w-full truncate font-medium">{o.label}</span>
              {sub && <span className="w-full truncate text-muted">{sub}</span>}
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
        aria-label={stuck ? `${lbl}${t("：", ": ")}${tk.title}` : labelFor("换模型继续：", "Switch model and continue: ", tk.title)}
      >
        <BusyIcon busy={busy} name="sliders" size={14} />{lbl}
      </Button>
      <Popover.Content placement="bottom start" className="w-72 max-w-[calc(100vw-24px)] p-0">
        <Popover.Dialog className="flex flex-col gap-2 p-3" aria-label={hdr}>
          <Popover.Heading>{hdr}</Popover.Heading>
          {tk.quotaPause?.kind === "usage_cap" && <p className={MUTED}>{t("当前处于用量上限保护，仅可切换本机模型，或放宽预算后重试。", "Usage cap is active. Switch to a local model or raise your cap before retrying.")}</p>}
          {error && <p className="break-words text-xs text-danger" role="alert">{error}</p>}
          {list}
        </Popover.Dialog>
      </Popover.Content>
    </Popover>
  );
}

export function TaskQuotaActions(p: ScopeProps & { onStop?: TicketAction; className?: string }) {
  const { t } = useI18n();
  const { ticket: tk, canQueueActions: canQ = true } = p;
  const quota = isTicketQuotaPaused(tk);
  if (!quota && !isTicketRunHealthStuck(tk)) return null;
  const items: ActionBtn<"retry" | "stop">[] = quota ? [
    retryBtn(tk, () => p.onResumeOverride(tk.id, { commandId: newDeliveryId(`quota-retry:${tk.id}`) })),
    ...(p.onStop ? [["stop", "ghost", "stop", labelFor("停止任务：", "Stop task: ", tk.title), t("停止", "Stop"), () => p.onStop!(tk.id), t("停止任务失败，请重试。", "Failed to stop task. Try again.")] as const] : []),
  ] : [];
  return (
    <ActionButtons
      items={items} canQueue={canQ} iconSize={14}
      cls={`flex flex-col gap-1.5${p.className ? ` ${p.className}` : ""}`} rowCls="flex flex-wrap items-center gap-1.5"
      prefix={(busy) => <QuotaResumePopover {...p} mode={quota ? "quota" : "stuck"} canQueueActions={canQ} isDisabled={busy} />}
    />
  );
}
