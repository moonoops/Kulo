import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button, Chip, Popover, ProgressBar, Separator, Spinner, Tabs } from "@heroui/react";
import { deriveConnectedExternalClients } from "@kulo/protocol";
import type * as P from "@kulo/protocol";
import { StatusAlert } from "../../components/ui-primitives";
import { useAbortableResource } from "../../lib/async-hooks";
import { useI18n } from "../../kulo-i18n";
import { kuloRest } from "../../kulo-api";
import { KuloIcon } from "../../kulo-icon";

type TranslateFn = (zh: string, en: string) => string;

const SEVERITY_META: Record<P.ExternalAgentQuotaSeverity, { rank: number; chip: "default" | "warning" | "danger"; bar: "accent" | "warning" | "danger"; text: string }> = {
  normal: { rank: 0, chip: "default", bar: "accent", text: "font-medium text-foreground" },
  warning: { rank: 1, chip: "warning", bar: "warning", text: "font-medium text-warning" },
  exhausted: { rank: 2, chip: "danger", bar: "danger", text: "font-medium text-danger" },
};

const STATUS_META: Record<P.ExternalAgentQuotaStatus, { order: number; color: "default" | "warning"; label?: [string, string] }> = {
  ok: { order: 0, color: "default" },
  api_key_billing: { order: 1, color: "default", label: ["API 按量", "API billing"] },
  unsupported: { order: 1, color: "default" },
  unauthenticated: { order: 2, color: "warning", label: ["未登录", "Not signed in"] },
  device_offline: { order: 2, color: "default", label: ["设备离线", "Offline"] },
  env_outdated: { order: 2, color: "warning", label: ["需更新设备", "Update required"] },
  unavailable: { order: 2, color: "default", label: ["暂不可用", "Unavailable"] },
};

const WINDOW_LABELS: Record<string, [string, string]> = { "5h": ["5 小时", "5h"], "7d": ["7 天", "7d"], Period: ["周期额度", "Period"], Extra: ["超额用量", "Extra"] };
const USAGE_RANGES: ReadonlyArray<["today" | "7" | "30", string, string]> = [["today", "今天", "Today"], ["7", "7 天", "7 days"], ["30", "30 天", "30 days"]];
const isAbort = (err: unknown) => (err instanceof DOMException || err instanceof Error) && err.name === "AbortError";

function itemPeakSeverity(item: P.ExternalClientQuotaItem): P.ExternalAgentQuotaSeverity {
  if (item.ordinaryUsageAllowed === false) return "exhausted";
  const rank = item.windows.reduce((m, w) => Math.max(m, SEVERITY_META[w.severity ?? "normal"].rank), 0);
  return rank === 2 ? "exhausted" : rank === 1 ? "warning" : "normal";
}

function formatWindowLabel(win: P.ExternalAgentQuotaWindow, t: TranslateFn): string {
  if (WINDOW_LABELS[win.label]) return t(...WINDOW_LABELS[win.label]!);
  if (win.label.endsWith(" 7d")) return t(`${win.label.slice(0, -3)} 7 天`, win.label);
  if (win.label.endsWith(" 5h")) return t(`${win.label.slice(0, -3)} 5 小时`, win.label);
  return win.label;
}

function formatResetLabel(resetsAt: number, nowMs: number, language: string, t: TranslateFn): string {
  const diffMs = resetsAt - nowMs;
  if (diffMs <= 60_000) return t("即将重置", "Resets soon");
  const diffMin = Math.round(diffMs / 60_000);
  if (diffMin < 60) return t(`${diffMin} 分钟后重置`, `Resets in ${diffMin}m`);
  if (diffMs < 86_400_000) return t(`${new Date(resetsAt).toLocaleTimeString(language, { hour: "2-digit", minute: "2-digit", hour12: false })} 重置`, `Resets ${new Date(resetsAt).toLocaleTimeString(language, { hour: "2-digit", minute: "2-digit", hour12: false })}`);
  const day = new Date(resetsAt).toLocaleDateString(language, { weekday: "short", month: "numeric", day: "numeric" });
  return t(`${day} 重置`, `Resets ${day}`);
}

function formatSyncTimestamp(fetchedAt: number, nowMs: number, t: TranslateFn): string {
  const diffSec = Math.max(0, Math.floor((nowMs - fetchedAt) / 1000));
  if (diffSec < 45) return t("刚刚更新", "Updated just now");
  const diffMin = Math.floor(diffSec / 60);
  return diffMin < 60 ? t(`${diffMin} 分钟前`, `${diffMin}m ago`) : t(`${Math.floor(diffMin / 60)} 小时前`, `${Math.floor(diffMin / 60)}h ago`);
}

const formatCurrency = (text: string) =>
  text.replace(/([€£¥$])(\d{4,})(\.\d+)?/g, (_m, sym: string, intPart: string, frac = "") => `${sym}${intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}${frac}`);

function formatCreditsCaption(item: P.ExternalClientQuotaItem, t: TranslateFn): string | undefined {
  const c = item.credits;
  if (!c) return undefined;
  if (c.unlimited) return t("无限 Credits", "Unlimited credits");
  const bal = c.balanceText ? formatCurrency(c.balanceText) : undefined;
  if (!c.isExtraUsage) return bal ? t(`Credits 余额 ${bal}`, `Credits balance ${bal}`) : undefined;
  if (bal && c.usedPercent !== undefined) return t(`超额已用 ${bal}（${c.usedPercent}%）`, `Extra used ${bal} (${c.usedPercent}%)`);
  if (bal) return t(`超额已用 ${bal}`, `Extra used ${bal}`);
  return c.usedPercent !== undefined ? t(`超额已用 ${c.usedPercent}%`, `Extra used ${c.usedPercent}%`) : t("已启用超额用量", "Extra usage enabled");
}

function latestQuotaFetchedAt(view: P.ExternalClientQuotasView | null): number | undefined {
  let maxAt: number | undefined;
  for (const item of view?.items ?? []) {
    if (item.status !== "unsupported" && item.fetchedAt && (!maxAt || item.fetchedAt > maxAt)) maxAt = item.fetchedAt;
  }
  return maxAt;
}

const LoadingRow = ({ label }: { label: string }) => <div className="flex items-center gap-2 py-6 text-xs text-muted"><Spinner size="sm" /><span>{label}</span></div>;

const BarRow = (p: { left: ReactNode; right: ReactNode; ariaLabel: string; value: number; color?: "accent" | "warning" | "danger" }) => (
  <div className="flex flex-col gap-1">
    <div className="flex items-center justify-between gap-2 text-xs">{p.left}{p.right}</div>
    <ProgressBar aria-label={p.ariaLabel} value={p.value} size="sm" color={p.color} className="w-full"><ProgressBar.Track><ProgressBar.Fill /></ProgressBar.Track></ProgressBar>
  </div>
);

export function ExternalQuotasSyncStatus(p: { quotaView: P.ExternalClientQuotasView | null; clockOffsetMs: number; loading: boolean; refreshing: boolean }) {
  const { t } = useI18n();
  const latestFetchedAt = useMemo(() => latestQuotaFetchedAt(p.quotaView), [p.quotaView]);
  if (p.refreshing) {
    return (
      <span className="flex min-w-0 items-center gap-1.5 text-xs tabular-nums text-muted" aria-live="polite">
        <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent animate-pulse motion-reduce:animate-none" />
        <span className="truncate">{t("更新中…", "Updating…")}</span>
      </span>
    );
  }
  if ((p.loading && !p.quotaView) || !latestFetchedAt) return null;
  return <span className="min-w-0 truncate text-xs tabular-nums text-muted" aria-live="polite">{formatSyncTimestamp(latestFetchedAt, Date.now() - p.clockOffsetMs, t)}</span>;
}

export function ExternalQuotasPanel(p: {
  quotaView: P.ExternalClientQuotasView | null; clockOffsetMs: number; loading: boolean;
  refreshing: boolean; error: string | null; showDeviceName: boolean; onRefresh: () => void;
}) {
  const { t, language } = useI18n();
  const items = useMemo(
    () => (p.quotaView?.items ?? []).map((item, idx) => ({ item, idx }))
      .sort((a, b) => (STATUS_META[a.item.status]?.order ?? 2) - (STATUS_META[b.item.status]?.order ?? 2) || a.idx - b.idx)
      .map(({ item }) => item),
    [p.quotaView],
  );
  const now = Date.now() - p.clockOffsetMs;

  return (
    <div className="flex flex-col gap-2" aria-busy={p.refreshing || undefined}>
      {p.loading && !p.quotaView ? <LoadingRow label={t("正在获取额度…", "Loading quotas…")} />
        : p.error && !p.quotaView ? <StatusAlert status="danger" action={<Button size="sm" variant="secondary" onPress={p.onRefresh}>{t("重试", "Retry")}</Button>}>{p.error}</StatusAlert>
        : p.quotaView ? (
          <div className="flex flex-col gap-2">
            {p.error && <span role="alert" className="text-xs text-danger">{p.error}</span>}
            {items.length > 0 && (
              <div className="scrollbar flex max-h-[min(24rem,52vh)] flex-col divide-y divide-separator overflow-y-auto">
                {items.map((item) => {
                  const isOk = item.status === "ok";
                  const meta = STATUS_META[item.status] ?? STATUS_META.unavailable;
                  const creditsCaption = isOk ? formatCreditsCaption(item, t) : undefined;
                  const chipLabel = isOk ? item.planLabel : meta.label ? t(...meta.label) : undefined;
                  const chipColor = isOk ? SEVERITY_META[itemPeakSeverity(item)].chip : meta.color;
                  return (
                    <div key={item.clientId} className="flex flex-col gap-2 py-2.5 first:pt-0.5 last:pb-0.5">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-baseline gap-1.5">
                          <span className="truncate text-sm font-medium text-foreground">{item.label}</span>
                          {p.showDeviceName && <span className="truncate text-xs text-muted">{item.envName}</span>}
                        </div>
                        {chipLabel && <Chip size="sm" variant="soft" color={chipColor}><Chip.Label title={isOk ? undefined : item.error}>{chipLabel}</Chip.Label></Chip>}
                      </div>
                      {isOk && item.windows.length > 0 ? (
                        <div className="flex flex-col gap-2">
                          {item.windows.map((win) => {
                            const winLabel = formatWindowLabel(win, t);
                            const resetLabel = win.resetsAt ? formatResetLabel(win.resetsAt, now, language, t) : undefined;
                            const sev = SEVERITY_META[win.severity ?? "normal"];
                            return (
                              <BarRow
                                key={win.id} value={win.usedPercent} color={sev.bar}
                                ariaLabel={t(`${item.label} ${winLabel} 已用额度`, `${item.label} ${winLabel} quota used`)}
                                left={<span className="truncate text-muted">{winLabel}</span>}
                                right={<span className="shrink-0 tabular-nums"><span className={sev.text}>{t(`已用 ${win.usedPercent}%`, `${win.usedPercent}% used`)}</span>{resetLabel && <span className="text-muted"> · {resetLabel}</span>}</span>}
                              />
                            );
                          })}
                        </div>
                      ) : isOk && item.planLabel === "Team" ? <span className="text-xs text-muted">{t("由团队统一管理配额", "Managed by team")}</span>
                        : !isOk || !creditsCaption ? <div className="flex items-center justify-between gap-2 text-xs"><span className="truncate text-muted">{t("已用额度", "Quota used")}</span><span className="shrink-0 font-mono tabular-nums text-muted">--- / ---</span></div>
                        : null}
                      {creditsCaption && <span className="text-xs tabular-nums text-muted">{creditsCaption}</span>}
                      {isOk && item.refreshError && <span className="text-xs text-danger">{item.refreshError}</span>}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : null}
    </div>
  );
}

export function UsageStatsPopover({ settings, envs, messagesCount }: { settings: P.KuloSettingsView | null; envs: P.EnvNodeDescriptor[]; messagesCount: number }) {
  const { t, language } = useI18n();
  const [open, setOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<"usage" | "quota">("usage");
  const [usageRange, setUsageRange] = useState<"today" | "7" | "30">("today");
  const [quotaView, setQuotaView] = useState<P.ExternalClientQuotasView | null>(null);
  const [clockOffsetMs, setClockOffsetMs] = useState(0);
  const [quotaLoading, setQuotaLoading] = useState(false);
  const [quotaRefreshing, setQuotaRefreshing] = useState(false);
  const [quotaError, setQuotaError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLElement>(null);
  const manualAbortRef = useRef<AbortController | null>(null);

  const connectedClients = useMemo(() => deriveConnectedExternalClients(settings?.blocks.roles.value, settings?.externalClients), [settings]);
  const hasExternalClients = connectedClients.length > 0;
  useEffect(() => { if (!hasExternalClients && activeTab !== "usage") setActiveTab("usage"); }, [hasExternalClients, activeTab]);

  const usage = useAbortableResource(() => kuloRest.getUsage(usageRange), [usageRange, messagesCount], {
    enabled: open && activeTab === "usage", keepPreviousOnReload: true, fallbackError: t("加载统计失败", "Failed to load usage"),
  });

  const applySnapshot = (next: P.ExternalClientQuotasView) => {
    setQuotaView(next);
    setClockOffsetMs(Date.now() - next.serverTime);
  };
  const runQuotaRefresh = async (force: boolean, signal: AbortSignal, isAlive: () => boolean) => {
    setQuotaRefreshing(true);
    try {
      const refreshed = await kuloRest.refreshExternalClientQuotas({ force }, { signal });
      if (isAlive() && !signal.aborted) applySnapshot(refreshed);
    } catch (err) {
      if (isAlive() && !signal.aborted && !isAbort(err)) setQuotaError(err instanceof Error ? err.message : t("刷新外部 Agent 额度失败", "Failed to refresh external agent quotas"));
    } finally {
      if (isAlive()) setQuotaRefreshing(false);
    }
  };

  useEffect(() => {
    if (!open || !hasExternalClients || activeTab !== "quota") {
      manualAbortRef.current?.abort();
      manualAbortRef.current = null;
      return;
    }
    const ctrl = new AbortController();
    let active = true;
    let inFlight = false;
    const sync = async (isInitial: boolean) => {
      if (!active || ctrl.signal.aborted || inFlight) return;
      inFlight = true;
      if (isInitial) {
        setQuotaError(null);
        if (!quotaView) setQuotaLoading(true);
      }
      try {
        const snapshot = await kuloRest.getExternalClientQuotas({ signal: ctrl.signal });
        if (!active || ctrl.signal.aborted) return;
        applySnapshot(snapshot);
        setQuotaLoading(false);
        if (snapshot.items.some((item) => item.canRefresh && item.stale)) await runQuotaRefresh(false, ctrl.signal, () => active);
      } catch (err) {
        if (active && !ctrl.signal.aborted && !isAbort(err)) {
          setQuotaError(err instanceof Error ? err.message : t("加载外部 Agent 额度失败", "Failed to load external agent quotas"));
          setQuotaLoading(false);
        }
      } finally {
        inFlight = false;
      }
    };
    void sync(true);
    const onFocus = () => void sync(false);
    window.addEventListener("focus", onFocus);
    const timer = window.setInterval(onFocus, 60_000);
    return () => {
      active = false;
      ctrl.abort();
      window.removeEventListener("focus", onFocus);
      window.clearInterval(timer);
      setQuotaRefreshing(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, hasExternalClients, activeTab, connectedClients.length]);

  const handleRetryRefresh = () => {
    if (quotaRefreshing) return;
    manualAbortRef.current?.abort();
    const ctrl = new AbortController();
    manualAbortRef.current = ctrl;
    setQuotaError(null);
    void runQuotaRefresh(true, ctrl.signal, () => true).finally(() => {
      if (manualAbortRef.current === ctrl) manualAbortRef.current = null;
      if (open && document.activeElement === document.body) dialogRef.current?.focus({ preventScroll: true });
    });
  };

  const showDeviceName = useMemo(() => {
    if (envs.filter((env) => env.executionKind !== "native-device").length > 1) return true;
    const list = quotaView?.items ?? connectedClients;
    return new Set(list.map((i) => i.kind)).size < list.length;
  }, [envs, quotaView, connectedClients]);

  const fmtTokens = (n: number) => n.toLocaleString(language, { notation: "compact", maximumFractionDigits: 1 });
  const usageSection = (
    <div className="flex flex-col gap-3" aria-busy={usage.loading || undefined}>
      <Tabs selectedKey={usageRange} onSelectionChange={(k) => setUsageRange(k as "today" | "7" | "30")} className="w-full">
        <Tabs.ListContainer className="w-fit max-w-full min-w-0 shrink-0">
          <Tabs.List aria-label={t("统计时间范围", "Usage period")} className="w-max">
            {USAGE_RANGES.map(([id, zh, en]) => <Tabs.Tab key={id} id={id} className="w-auto shrink-0 whitespace-nowrap">{t(zh, en)}<Tabs.Indicator /></Tabs.Tab>)}
          </Tabs.List>
        </Tabs.ListContainer>
      </Tabs>
      {usage.loading && !usage.data ? <LoadingRow label={t("正在加载统计…", "Loading usage…")} />
        : usage.error && !usage.data ? <StatusAlert status="danger" action={<Button size="sm" variant="secondary" onPress={() => void usage.reload()}>{t("重试", "Retry")}</Button>}>{usage.error}</StatusAlert>
        : usage.data ? (
          <div className="flex flex-col gap-3">
            {usage.error && <span role="alert" className="text-xs text-danger">{usage.error}</span>}
            <div className="flex items-baseline gap-1.5"><strong className="text-2xl font-semibold tabular-nums text-foreground">{fmtTokens(usage.data.totalTokens)}</strong><span className="text-xs text-muted">tokens</span></div>
            <div className="flex items-center gap-4 text-xs tabular-nums text-muted">
              <span>{t(`${usage.data.turns} 轮`, `${usage.data.turns} turns`)}</span>
              {usage.data.cacheHitRate !== undefined && <span>{t(`缓存命中 ${(usage.data.cacheHitRate * 100).toFixed(1)}%`, `Cache hit ${(usage.data.cacheHitRate * 100).toFixed(1)}%`)}</span>}
            </div>
            {usage.data.models.length > 0 && (
              <>
                <Separator />
                <div className="scrollbar flex max-h-44 flex-col gap-2.5 overflow-y-auto">
                  {usage.data.models.map((m) => (
                    <BarRow
                      key={`${m.provider ?? ""}/${m.model}`} ariaLabel={t(`${m.model} 用量占比`, `${m.model} usage share`)}
                      value={Math.max(4, usage.data!.totalTokens > 0 ? Math.round((m.totalTokens / usage.data!.totalTokens) * 100) : 0)}
                      left={<span className="truncate font-mono text-foreground" title={[m.provider, m.model].filter(Boolean).join(" / ")}>{m.model}</span>}
                      right={<span className="shrink-0 tabular-nums text-muted">{fmtTokens(m.totalTokens)}</span>}
                    />
                  ))}
                </div>
              </>
            )}
          </div>
        ) : null}
    </div>
  );

  return (
    <Popover isOpen={open} onOpenChange={setOpen}>
      <Button isIconOnly variant="ghost" aria-label={t("使用统计", "Usage")}><KuloIcon name="chart" size={18} /></Button>
      <Popover.Content placement="top start" className="w-[360px] max-w-[calc(100vw-24px)] motion-reduce:animate-none">
        <Popover.Dialog ref={dialogRef} aria-label={t("使用统计", "Usage")} className="flex flex-col gap-3 outline-none">
          {hasExternalClients ? (
            <Tabs selectedKey={activeTab} onSelectionChange={(k) => setActiveTab(k as "usage" | "quota")} className="w-full">
              <div className="flex min-w-0 items-center justify-between gap-2">
                <Tabs.ListContainer className="w-fit max-w-full min-w-0 shrink-0">
                  <Tabs.List aria-label={t("统计视图", "Usage view")} className="w-max">
                    <Tabs.Tab id="usage" className="w-auto shrink-0 whitespace-nowrap">{t("用量", "Usage")}<Tabs.Indicator /></Tabs.Tab>
                    <Tabs.Tab id="quota" className="w-auto shrink-0 whitespace-nowrap">{t("外部 Agent", "External Agents")}<Tabs.Indicator /></Tabs.Tab>
                  </Tabs.List>
                </Tabs.ListContainer>
                {activeTab === "quota" && <ExternalQuotasSyncStatus quotaView={quotaView} clockOffsetMs={clockOffsetMs} loading={quotaLoading} refreshing={quotaRefreshing} />}
              </div>
              <Tabs.Panel id="usage" className="mt-3 w-full p-0">{usageSection}</Tabs.Panel>
              <Tabs.Panel id="quota" className="mt-3 w-full p-0">
                <ExternalQuotasPanel quotaView={quotaView} clockOffsetMs={clockOffsetMs} loading={quotaLoading} refreshing={quotaRefreshing} error={quotaError} showDeviceName={showDeviceName} onRefresh={handleRetryRefresh} />
              </Tabs.Panel>
            </Tabs>
          ) : (
            <>
              <Popover.Heading className="text-sm font-semibold text-foreground">{t("使用统计", "Usage")}</Popover.Heading>
              {usageSection}
            </>
          )}
        </Popover.Dialog>
      </Popover.Content>
    </Popover>
  );
}
