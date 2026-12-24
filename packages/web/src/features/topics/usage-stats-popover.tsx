import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button, Chip, Popover, ProgressBar, Separator, Spinner, Tabs } from "@heroui/react";
import { deriveConnectedExternalClients } from "@kulo/protocol";
import type * as P from "@kulo/protocol";
import { formatRedactedError, useAbortableResource, usePolling } from "../../lib/async-hooks";
import { useI18n } from "../../kulo-i18n";
import { kuloRest } from "../../kulo-api";
import { ErrAlert, focusEl, icon } from "./topic-row";

type TFn = (zh: string, en: string) => string;
type QuotaBase = { quotaView: P.ExternalClientQuotasView | null; clockOffsetMs: number; loading: boolean; refreshing: boolean };
type QI = P.ExternalClientQuotaItem;
const SEV = { normal: ["default", "accent", "text-foreground"], warning: ["warning", "warning", "text-warning"], exhausted: ["danger", "danger", "text-danger"] } as const;
const ORDER: Partial<Record<P.ExternalAgentQuotaStatus, number>> = { ok: 0, api_key_billing: 1, unsupported: 1 };
const ST_LBL: Partial<Record<P.ExternalAgentQuotaStatus, [string, string]>> = {
  api_key_billing: ["API 按量", "API billing"], unauthenticated: ["未登录", "Not signed in"],
  device_offline: ["设备离线", "Offline"], env_outdated: ["需更新设备", "Update required"], unavailable: ["暂不可用", "Unavailable"],
};
const WIN_LBL: Record<string, [string, string]> = { "5h": ["5 小时", "5h"], "7d": ["7 天", "7d"], Period: ["周期额度", "Period"], Extra: ["超额用量", "Extra"] };
const RANGES: ReadonlyArray<["today" | "7" | "30", string, string]> = [["today", "今天", "Today"], ["7", "7 天", "7 days"], ["30", "30 天", "30 days"]];
const isAbort = (e: unknown) => (e as { name?: string })?.name === "AbortError";
const fmtCur = (s: string) => s.replace(/([€£¥$])(\d{4,})(\.\d+)?/g, (_m, c: string, n: string, f = "") => `${c}${n.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}${f}`);
const latestAt = (v: P.ExternalClientQuotasView | null) =>
  v?.items.reduce<number | undefined>((m, i) => (i.status !== "unsupported" && i.fetchedAt && (!m || i.fetchedAt > m) ? i.fetchedAt : m), undefined);
const peakSev = (it: QI): P.ExternalAgentQuotaSeverity =>
  it.ordinaryUsageAllowed === false || it.windows.some((w) => w.severity === "exhausted") ? "exhausted"
    : it.windows.some((w) => w.severity === "warning") ? "warning" : "normal";
const winLbl = (l: string, t: TFn) =>
  WIN_LBL[l] ? t(...WIN_LBL[l]!) : l.endsWith(" 7d") ? t(`${l.slice(0, -3)} 7 天`, l) : l.endsWith(" 5h") ? t(`${l.slice(0, -3)} 5 小时`, l) : l;
function resetLbl(at: number, now: number, lang: string, t: TFn) {
  const d = at - now;
  if (d <= 60_000) return t("即将重置", "Resets soon");
  const m = Math.round(d / 60_000);
  if (m < 60) return t(`${m} 分钟后重置`, `Resets in ${m}m`);
  const dt = new Date(at);
  const s = d < 86_400_000 ? dt.toLocaleTimeString(lang, { hour: "2-digit", minute: "2-digit", hour12: false })
    : dt.toLocaleDateString(lang, { weekday: "short", month: "numeric", day: "numeric" });
  return t(`${s} 重置`, `Resets ${s}`);
}
function syncAge(at: number, now: number, t: TFn) {
  const sec = Math.max(0, Math.floor((now - at) / 1000));
  if (sec < 45) return t("刚刚更新", "Updated just now");
  const m = Math.floor(sec / 60);
  return m < 60 ? t(`${m} 分钟前`, `${m}m ago`) : t(`${Math.floor(m / 60)} 小时前`, `${Math.floor(m / 60)}h ago`);
}
function creditsTxt(c: QI["credits"], t: TFn) {
  if (!c) return undefined;
  if (c.unlimited) return t("无限 Credits", "Unlimited credits");
  const b = c.balanceText ? fmtCur(c.balanceText) : undefined;
  const u = c.usedPercent;
  if (!c.isExtraUsage) return b ? t(`Credits 余额 ${b}`, `Credits balance ${b}`) : undefined;
  return b ? t(`超额已用 ${b}${u != null ? `（${u}%）` : ""}`, `Extra used ${b}${u != null ? ` (${u}%)` : ""}`)
    : u != null ? t(`超额已用 ${u}%`, `Extra used ${u}%`) : t("已启用超额用量", "Extra usage enabled");
}
const BarRow = ({ l, r, label, v, color }: { l: ReactNode; r: ReactNode; label: string; v?: number; color?: "accent" | "warning" | "danger" }) => (
  <div className="flex flex-col gap-1">
    <div className="flex items-center justify-between gap-2 text-xs">{l}{r}</div>
    {v != null && <ProgressBar aria-label={label} value={v} size="sm" color={color} className="w-full"><ProgressBar.Track><ProgressBar.Fill /></ProgressBar.Track></ProgressBar>}
  </div>
);
const AsyncBody = (p: { ld: boolean; err: string | null; ok: boolean; msg: string; retry: () => void; children: ReactNode }) => (
  p.ld && !p.ok ? <div className="flex items-center gap-2 py-6 text-xs text-muted"><Spinner size="sm" /><span>{p.msg}</span></div>
    : p.err && !p.ok ? <ErrAlert msg={p.err} retry={p.retry} v="secondary" />
    : p.ok ? <>{p.children}</> : null
);

export function ExternalQuotasSyncStatus(p: QuotaBase) {
  const { t } = useI18n();
  const at = latestAt(p.quotaView);
  const cls = "min-w-0 text-xs tabular-nums text-muted";
  if (p.refreshing) return (
    <span className={`flex items-center gap-1.5 ${cls}`} aria-live="polite">
      <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent animate-pulse motion-reduce:animate-none" /><span className="truncate">{t("更新中…", "Updating…")}</span>
    </span>
  );
  return (p.loading && !p.quotaView) || !at ? null : <span className={`truncate ${cls}`} aria-live="polite">{syncAge(at, Date.now() - p.clockOffsetMs, t)}</span>;
}
export function ExternalQuotasPanel(p: QuotaBase & { error: string | null; showDeviceName: boolean; onRefresh: () => void }) {
  const { t, language } = useI18n();
  const items = [...(p.quotaView?.items ?? [])].sort((a, b) => (ORDER[a.status] ?? 2) - (ORDER[b.status] ?? 2));
  const now = Date.now() - p.clockOffsetMs;
  const renderWin = (it: QI, w: QI["windows"][number]) => {
    const wl = winLbl(w.label, t);
    const rs = w.resetsAt ? resetLbl(w.resetsAt, now, language, t) : undefined;
    const sv = SEV[w.severity ?? "normal"];
    const r = (
      <span className="shrink-0 tabular-nums">
        <span className={`font-medium ${sv[2]}`}>{t(`已用 ${w.usedPercent}%`, `${w.usedPercent}% used`)}</span>{rs && <span className="text-muted"> · {rs}</span>}
      </span>
    );
    return <BarRow key={w.id} v={w.usedPercent} color={sv[1]} label={t(`${it.label} ${wl} 已用额度`, `${it.label} ${wl} quota used`)}
      l={<span className="truncate text-muted">{wl}</span>} r={r} />;
  };
  const renderItem = (it: QI) => {
    const ok = it.status === "ok";
    const cr = ok ? creditsTxt(it.credits, t) : undefined;
    const st = ST_LBL[it.status];
    const cl = ok ? it.planLabel : st && t(...st);
    const cc = ok ? SEV[peakSev(it)][0] : it.status === "unauthenticated" || it.status === "env_outdated" ? "warning" : "default";
    const body = ok && it.windows.length ? <div className="flex flex-col gap-2">{it.windows.map((w) => renderWin(it, w))}</div>
      : ok && it.planLabel === "Team" ? <span className="text-xs text-muted">{t("由团队统一管理配额", "Managed by team")}</span>
      : !ok || !cr ? (
        <div className="flex items-center justify-between gap-2 text-xs">
          <span className="truncate text-muted">{t("已用额度", "Quota used")}</span><span className="shrink-0 font-mono tabular-nums text-muted">--- / ---</span>
        </div>
      ) : null;
    return (
      <div key={it.clientId} className="flex flex-col gap-2 py-2.5 first:pt-0.5 last:pb-0.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-baseline gap-1.5">
            <span className="truncate text-sm font-medium text-foreground">{it.label}</span>
            {p.showDeviceName && <span className="truncate text-xs text-muted">{it.envName}</span>}
          </div>
          {cl && <Chip size="sm" variant="soft" color={cc}><Chip.Label title={ok ? undefined : it.error}>{cl}</Chip.Label></Chip>}
        </div>
        {body}
        {cr && <span className="text-xs tabular-nums text-muted">{cr}</span>}
        {ok && it.refreshError && <span className="text-xs text-danger">{it.refreshError}</span>}
      </div>
    );
  };
  return (
    <div className="flex flex-col gap-2" aria-busy={p.refreshing || undefined}>
      <AsyncBody ld={p.loading} err={p.error} ok={!!p.quotaView} msg={t("正在获取额度…", "Loading quotas…")} retry={p.onRefresh}>
        {p.error && <span role="alert" className="text-xs text-danger">{p.error}</span>}
        {items.length > 0 && <div className="scrollbar flex max-h-[min(24rem,52vh)] flex-col divide-y divide-separator overflow-y-auto">{items.map(renderItem)}</div>}
      </AsyncBody>
    </div>
  );
}

export function UsageBreakdown({ data }: { data: P.UsageStatsView }) {
  const { t, language } = useI18n();
  const fmtTok = (n: number) => n.toLocaleString(language, { notation: "compact", maximumFractionDigits: 1 });
  const background = data.backgroundTurns ?? 0, chats = data.turns - background;
  const unknown = t("未上报", "Not reported");
  return (
    <>
      <div className="flex items-baseline gap-1.5">
        {data.totalTokens || !data.turns
          ? <><strong className="text-2xl font-semibold tabular-nums text-foreground">{fmtTok(data.totalTokens)}</strong>
            <span className="text-xs text-muted">{data.unreportedTurns ? t("已上报 tokens", "reported tokens") : "tokens"}</span></>
          : <strong className="text-lg font-semibold text-foreground">{unknown}</strong>}
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs tabular-nums text-muted">
        <span>{t(`${chats} 轮`, `${chats} turns`)}</span>
        {background > 0 && <span>{t(`后台 ${background} 次`, `${background} background`)}</span>}
        {data.cacheHitRate != null && <span>{t(`缓存命中 ${(data.cacheHitRate * 100).toFixed(1)}%`, `Cache hit ${(data.cacheHitRate * 100).toFixed(1)}%`)}</span>}
      </div>
      {!!data.models.length && <>
        <Separator />
        <div className="scrollbar flex max-h-44 flex-col gap-2.5 overflow-y-auto">
          {data.models.map((m, i) => {
            const name = m.provider === "local-managed" ? t("本机托管", "Local runtime")
              : m.connectionName || m.provider || t("未知连接", "Unknown connection");
            const source = m.source === "background" ? t("后台", "Background") : t("对话", "Chat");
            const model = m.model || t("未知模型", "Unknown model");
            const label = `${name} · ${source} · ${model}`;
            const share = m.totalTokens > 0 && data.totalTokens > 0 ? m.totalTokens / data.totalTokens * 100 : undefined;
            return <BarRow key={`${m.connectionId ?? m.provider}/${model}/${m.source}/${i}`} label={t(`${label} 用量占比`, `${label} usage share`)}
              v={share}
              l={<span className="min-w-0 wrap-anywhere">
                <span className="font-medium text-foreground">{name}</span>
                <span className="text-muted"> · {source}</span>
                <span className="block font-mono text-muted">{model}</span>
              </span>}
              r={<span className="shrink-0 text-right tabular-nums text-muted">
                {share == null ? unknown : fmtTok(m.totalTokens)}
                {share != null && !!m.unreportedTurns && <span className="block">{t(`${m.unreportedTurns} 次未上报`, `${m.unreportedTurns} unreported`)}</span>}
              </span>} />;
          })}
        </div>
      </>}
    </>
  );
}

export function UsageStatsPopover({ settings, envs, messagesCount }: { settings: P.KuloSettingsView | null; envs: P.EnvNodeDescriptor[]; messagesCount: number }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<"usage" | "quota">("usage");
  const [range, setRange] = useState<"today" | "7" | "30">("today");
  const [q, setQ] = useState<QuotaBase & { error: string | null }>({ quotaView: null, clockOffsetMs: 0, loading: false, refreshing: false, error: null });
  const dlg = useRef<HTMLElement>(null);
  const st = useRef({ ctrl: null as AbortController | null, busy: false, q }).current;
  st.q = q;
  const clients = useMemo(() => deriveConnectedExternalClients(settings?.blocks.roles.value, settings?.externalClients), [settings]);
  const hasExt = clients.length > 0;
  const quotaOn = open && hasExt && tab === "quota";
  useEffect(() => { if (!hasExt && tab !== "usage") setTab("usage"); }, [hasExt, tab]);
  const usage = useAbortableResource(() => kuloRest.getUsage(range), [range, messagesCount], {
    enabled: open && tab === "usage", keepPreviousOnReload: true, fallbackError: t("加载统计失败", "Failed to load usage"),
  });
  const patchQ = (p: Partial<typeof q>) => setQ((c) => ({ ...c, ...p }));
  const apply = (quotaView: P.ExternalClientQuotasView) => patchQ({ quotaView, clockOffsetMs: Date.now() - quotaView.serverTime, loading: false });
  const abortQ = () => {
    st.ctrl?.abort();
    st.ctrl = null;
  };
  const loadQ = async (mode: "init" | "poll" | "force") => {
    const force = mode === "force";
    if (force ? st.q.refreshing : st.busy) return;
    if (force) st.ctrl?.abort();
    const ctrl = (st.ctrl = mode === "poll" && st.ctrl ? st.ctrl : new AbortController());
    const sig = ctrl.signal;
    st.busy = true;
    if (mode !== "poll") patchQ({ error: null, ...(mode === "init" && !st.q.quotaView ? { loading: true } : {}) });
    let ref = false;
    const doRef = async (f: boolean) => {
      ref = true;
      patchQ({ refreshing: true });
      const next = await kuloRest.refreshExternalClientQuotas({ force: f }, { signal: sig });
      if (!sig.aborted) apply(next);
    };
    try {
      if (force) await doRef(true);
      else {
        const snap = await kuloRest.getExternalClientQuotas({ signal: sig });
        if (sig.aborted) return;
        apply(snap);
        if (snap.items.some((i) => i.canRefresh && i.stale)) await doRef(false);
      }
    } catch (e) {
      const fb = t(`${ref ? "刷新" : "加载"}外部 Agent 额度失败`, `Failed to ${ref ? "refresh" : "load"} external agent quotas`);
      if (!sig.aborted && !isAbort(e)) patchQ({ error: formatRedactedError(e, fb), loading: false });
    } finally {
      st.busy = false;
      if (!sig.aborted && ref) patchQ({ refreshing: false });
      if (force && open) focusEl(dlg.current, true);
    }
  };
  useEffect(() => {
    if (!quotaOn) return abortQ();
    void loadQ("init");
    const onFocus = () => void loadQ("poll");
    window.addEventListener("focus", onFocus);
    return () => {
      abortQ();
      window.removeEventListener("focus", onFocus);
      patchQ({ refreshing: false });
    };
  }, [quotaOn, clients.length]);
  usePolling(() => loadQ("poll"), 60_000, { enabled: quotaOn });

  const qList = q.quotaView?.items ?? clients;
  const showDev = envs.filter((e) => e.executionKind !== "native-device").length > 1 || new Set(qList.map((i) => i.kind)).size < qList.length;
  const uLbl = t("使用统计", "Usage");
  const d = usage.data?.range === range ? usage.data : null;
  const usageBody = d && (
    <>
      {usage.error && <span role="alert" className="text-xs text-danger">{usage.error}</span>}
      <UsageBreakdown data={d} />
    </>
  );
  const usageSec = (
    <div className="flex flex-col gap-3" aria-busy={usage.loading || undefined}>
      <Tabs selectedKey={range} onSelectionChange={(k) => setRange(k as "today" | "7" | "30")} className="w-full">
        <Tabs.ListContainer className="w-fit max-w-full min-w-0 shrink-0">
          <Tabs.List aria-label={t("统计时间范围", "Usage period")} className="w-max">
            {RANGES.map(([id, zh, en]) => <Tabs.Tab key={id} id={id} className="w-auto shrink-0 whitespace-nowrap">{t(zh, en)}<Tabs.Indicator /></Tabs.Tab>)}
          </Tabs.List>
        </Tabs.ListContainer>
      </Tabs>
      <AsyncBody ld={usage.loading} err={usage.error} ok={!!d} msg={t("正在加载统计…", "Loading usage…")} retry={() => void usage.reload()}>{usageBody}</AsyncBody>
    </div>
  );
  const content = hasExt ? (
    <Tabs selectedKey={tab} onSelectionChange={(k) => setTab(k as "usage" | "quota")} className="w-full">
      <div className="flex min-w-0 items-center justify-between gap-2">
        <Tabs.ListContainer className="w-fit max-w-full min-w-0 shrink-0">
          <Tabs.List aria-label={t("统计视图", "Usage view")} className="w-max">
            <Tabs.Tab id="usage" className="w-auto shrink-0 whitespace-nowrap">{t("用量", "Usage")}<Tabs.Indicator /></Tabs.Tab>
            <Tabs.Tab id="quota" className="w-auto shrink-0 whitespace-nowrap">{t("外部 Agent", "External Agents")}<Tabs.Indicator /></Tabs.Tab>
          </Tabs.List>
        </Tabs.ListContainer>
        {tab === "quota" && <ExternalQuotasSyncStatus {...q} />}
      </div>
      <Tabs.Panel id="usage" className="mt-3 w-full p-0">{usageSec}</Tabs.Panel>
      <Tabs.Panel id="quota" className="mt-3 w-full p-0"><ExternalQuotasPanel {...q} showDeviceName={showDev} onRefresh={() => void loadQ("force")} /></Tabs.Panel>
    </Tabs>
  ) : <><Popover.Heading className="text-sm font-semibold text-foreground">{uLbl}</Popover.Heading>{usageSec}</>;
  return (
    <Popover isOpen={open} onOpenChange={setOpen}>
      <Button isIconOnly variant="ghost" aria-label={uLbl}>{icon("chart", 18)}</Button>
      <Popover.Content placement="top start" className="w-[360px] max-w-[calc(100vw-24px)] motion-reduce:animate-none">
        <Popover.Dialog ref={dlg} aria-label={uLbl} className="flex flex-col gap-3 outline-none">{content}</Popover.Dialog>
      </Popover.Content>
    </Popover>
  );
}
