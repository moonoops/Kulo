import { useMemo, useState } from "react";
import { Button, Chip, Meter, Popover, Separator, Skeleton, Tooltip } from "@heroui/react";
import { deriveConnectedExternalClients, EXTERNAL_AGENT_QUOTA_CAPABILITY } from "@kulo/protocol";
import type { EnvNodeDescriptor, ExternalAgentQuotaStatus, ExternalAgentQuotaWindow, ExternalClientQuotaItem, KuloSettingsView } from "@kulo/protocol";
import { useI18n, type Translate } from "../../kulo-i18n";
import { icon } from "./topic-row";
import { useExternalAgentQuotas, type QuotaState } from "./use-external-agent-quotas";

const statusLabels: Record<Exclude<ExternalAgentQuotaStatus, "ok">, [string, string]> = {
  api_key_billing: ["API 按量计费", "API billing"], unauthenticated: ["未登录", "Not signed in"],
  device_offline: ["设备离线", "Device offline"], env_outdated: ["需更新设备端", "Update required"],
  unavailable: ["暂时无法获取额度", "Quota unavailable"], unsupported: ["暂不支持查询额度", "Quota not supported"],
};

function windowLabel(label: string, t: Translate) {
  if (label === "Period") return t("本周期", "This period");
  if (label === "Extra") return t("额外额度", "Extra");
  return t(label.replace(/(^| )(\d+)([mhd])$/, (_, space, n, unit) =>
    space + n + (unit === "h" ? " 小时" : unit === "d" ? " 天" : " 分钟")), label);
}

function resetLabel(at: number, now: number, locale: string, t: Translate) {
  if (at <= now) return t("重置待确认", "Reset pending");
  const date = new Date(at);
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  const time = date.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const day = date.toDateString() === new Date(now).toDateString() ? ""
    : date.toDateString() === tomorrow.toDateString() ? t("明天", "tomorrow")
    : date.toLocaleDateString(locale, { month: "short", day: "numeric" });
  const when = day ? `${day} ${time}` : time;
  return t(`${when} 重置`, `Resets ${when}`);
}

function syncLabel(items: ExternalClientQuotaItem[], now: number, t: Translate) {
  const times = items.flatMap(item => item.status === "ok" && item.fetchedAt ? [item.fetchedAt] : []);
  if (!times.length) return null;
  const minutes = Math.floor((now - Math.min(...times)) / 60_000);
  if (minutes < 1) return t("刚刚更新", "Just updated");
  if (minutes < 60) return t(`${minutes} 分钟前更新`, `Updated ${minutes}m ago`);
  const hours = Math.floor(minutes / 60);
  return t(`${hours} 小时前更新`, `Updated ${hours}h ago`);
}

function creditsLabel(credits: ExternalClientQuotaItem["credits"], t: Translate) {
  if (!credits) return null;
  if (credits.unlimited) return t("Credits 不限额", "Unlimited credits");
  const amount = credits.balanceText?.replace(/([€£¥$])(\d{4,})/g, (_, currency, n: string) =>
    currency + n.replace(/\B(?=(\d{3})+(?!\d))/g, ","));
  if (!credits.isExtraUsage) return amount ? t(`Credits 余额 ${amount}`, `Credits balance ${amount}`) : null;
  if (credits.usedPercent != null) {
    const left = 100 - credits.usedPercent;
    return t(`额外额度剩余 ${left}%`, `${left}% extra quota remaining`);
  }
  // Extra usage reports spend (optionally paired with a limit), never a balance.
  return amount ? t(`额外消费 ${amount}`, `Extra spending ${amount}`) : t("已启用额外额度", "Extra usage enabled");
}

function QuotaMeter({ agent, window: w, now }: { agent: string; window: ExternalAgentQuotaWindow; now: number }) {
  const { t, locale } = useI18n();
  const label = windowLabel(w.label, t);
  const reset = w.resetsAt ? resetLabel(w.resetsAt, now, locale, t) : undefined;
  const left = Math.max(0, Math.min(100, 100 - w.usedPercent));
  const color = w.severity === "exhausted" ? "danger" : w.severity === "warning" ? "warning" : "accent";
  const name = t(`${agent} ${label} 剩余额度`, `${agent} ${label} remaining quota`);
  return (
    <Meter size="sm" value={left} color={color} aria-label={name} valueLabel={reset ? left + "%, " + reset : undefined}
      className="items-baseline gap-x-2">
      <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-sm">
        <span className="wrap-anywhere">{label}</span>
        {reset && <span className="text-xs tabular-nums text-muted">{reset}</span>}
      </span>
      <Meter.Output className="text-lg font-semibold">{left}%</Meter.Output>
      <Meter.Track><Meter.Fill /></Meter.Track>
    </Meter>
  );
}

function AgentQuota({ item, showDevice, now, busy }: { item: ExternalClientQuotaItem; showDevice: boolean; now: number; busy: boolean }) {
  const { t } = useI18n();
  const pending = busy && item.status === "unavailable" && item.stale && item.canRefresh;
  const credits = creditsLabel(item.credits, t);
  const agent = showDevice ? `${item.label} · ${item.envName}` : item.label;
  return (
    <section aria-label={agent} className="flex min-w-0 flex-col gap-2 py-4 first:pt-0 last:pb-0">
      <div className="flex min-w-0 items-center gap-2">
        <span className="truncate text-sm font-semibold" title={item.label}>{item.label}</span>
        {item.status === "ok" && item.planLabel && <Chip size="sm" variant="soft" className="max-w-[45%]">
          <Chip.Label className="truncate">{item.planLabel}</Chip.Label>
        </Chip>}
        {showDevice && <span className="ml-auto truncate text-xs text-muted" title={item.envName}>{item.envName}</span>}
      </div>
      {item.status !== "ok" ? <span className="text-xs text-muted">{pending ? t("正在查询额度…", "Checking quota…") : t(...statusLabels[item.status])}</span> : <>
        {item.ordinaryUsageAllowed === false && <span className="text-xs text-danger">{t("常规额度受限", "Standard usage restricted")}</span>}
        {item.windows.map(w => <QuotaMeter key={w.id} agent={agent} window={w} now={now} />)}
        {credits && <span className="text-xs tabular-nums text-muted">{credits}</span>}
        {!credits && !item.windows.length && item.ordinaryUsageAllowed !== false && <span className="text-xs text-muted">
          {item.planLabel === "Team" ? t("额度由团队管理", "Quota managed by your team") : t("未提供额度数据", "No quota reported")}
        </span>}
      </>}
      {item.refreshError && <span className="text-xs text-muted">{t("更新失败，显示上次结果", "Update failed. Showing previous data.")}</span>}
    </section>
  );
}

export function QuotaPanel({ view, clockOffsetMs, busy, error, refresh, showDevice }: QuotaState & { refresh: () => void; showDevice: boolean }) {
  const { t } = useI18n();
  const now = Date.now() - clockOffsetMs;
  const items = [...(view?.items ?? [])].sort((a, b) => Number(b.canRefresh) - Number(a.canRefresh));
  const action = error ? t("重试", "Retry") : t("刷新额度", "Refresh quota");
  const status = busy ? t("更新中…", "Updating…") : syncLabel(items, now, t);
  return <>
    <div className="flex min-w-0 items-center gap-2">
      <Popover.Heading className="mr-auto shrink-0">{t("剩余额度", "Remaining quota")}</Popover.Heading>
      <span role="status" className="truncate text-xs tabular-nums text-muted">{status}</span>
      {(error || !items.length || items.some(i => i.canRefresh)) && <Button size="sm" variant="ghost" isIconOnly aria-label={action}
        isPending={busy} onPress={refresh}>{icon("refresh", 16, busy ? "animate-spin motion-reduce:animate-none" : true)}</Button>}
    </div>
    <Separator />
    {!view && !error && <div className="flex flex-col gap-3" aria-busy="true">
      <Skeleton animationType="none" className="h-4 w-24" />
      <Skeleton animationType="none" className="h-2 w-full" />
    </div>}
    {!!items.length && <div className="scrollbar max-h-[min(26rem,60dvh)] divide-y divide-separator overflow-y-auto" aria-busy={busy}>
      {items.map(item => <AgentQuota key={item.clientId} item={item} now={now} showDevice={showDevice} busy={busy} />)}
    </div>}
    {view && !items.length && !error && <span className="text-sm text-muted">{t("暂无额度数据", "No quota data")}</span>}
    {error && <span role="alert" className="text-sm text-danger">{error === "permission" ? t("无权查看额度", "Access denied")
      : items.length ? t("更新失败，显示上次结果", "Update failed. Showing previous data.") : t("无法获取额度，请重试", "Could not load quota. Try again.")}</span>}
  </>;
}

function QuotaPopover({ showDevice }: { showDevice: boolean }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const quota = useExternalAgentQuotas(open);
  const label = t("剩余额度", "Remaining quota");
  return <Popover isOpen={open} onOpenChange={setOpen}>
    <Tooltip delay={350} closeDelay={0} isDisabled={open}>
      <Button isIconOnly variant="ghost" aria-label={label}>{icon("gauge", 18)}</Button>
      <Tooltip.Content placement="top">{label}</Tooltip.Content>
    </Tooltip>
    <Popover.Content placement="top start" className="w-[340px] max-w-[calc(100vw-24px)] motion-reduce:animate-none">
      <Popover.Dialog aria-label={label} className="flex flex-col gap-3 outline-none">
        <QuotaPanel {...quota} showDevice={showDevice} />
      </Popover.Dialog>
    </Popover.Content>
  </Popover>;
}

export function ExternalAgentQuotaPopover({ settings, envs }: { settings: KuloSettingsView | null; envs: EnvNodeDescriptor[] }) {
  const clients = useMemo(() => deriveConnectedExternalClients(settings?.blocks.roles.value, settings?.externalClients), [settings]);
  if (!clients.length) return null;
  const scope = clients.map(c => {
    const env = envs.find(e => e.id === c.envId);
    return [c.id, c.kind, c.envId, c.updatedAt, c.verifiedAt, c.version, env?.online, env?.capabilities.includes(EXTERNAL_AGENT_QUOTA_CAPABILITY)];
  });
  const showDevice = envs.filter(e => e.executionKind !== "native-device").length > 1 || new Set(clients.map(c => c.kind)).size < clients.length;
  return <QuotaPopover key={JSON.stringify(scope)} showDevice={showDevice} />;
}
