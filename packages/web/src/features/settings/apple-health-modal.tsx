import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button, Chip, Modal, Spinner, Table, Tabs, type ChipProps } from "@heroui/react";
import * as P from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { AppModal, SelectField, SettingsTable, StatusAlert, SwitchRow } from "../../components/ui-primitives";
import { KuloApiError } from "../../kulo-api";
import { translate as t, useI18n } from "../../kulo-i18n";
import { formatRedactedError, usePolling } from "../../lib/async-hooks";
import { AppleHealthProfileSection, AppleHealthTrainingSection } from "./apple-health-profile-section";
import { FoldSection } from "./connection-setup-inputs";
import * as api from "./health-api";
import { SettingsList } from "./settings-layout";

type HealthTab = "overview" | "profile" | "training";
type Confirm = { kind: "clear"; epoch: number } | { kind: "remove"; src: P.AppleHealthSourceSummary } | { kind: "checkin"; item: P.MainCheckin };
interface Loaded {
  status?: api.AppleHealthOwnerStatusView; ext?: P.AppleHealthExtConfig | null;
  coverage?: api.AppleHealthCoverageResponse | null; checkins: P.MainCheckin[] | null;
  summary?: api.AppleHealthSummaryPreview; job?: P.AppleHealthImportJobStatus; reading: boolean;
}

const EMPTY: Loaded = { checkins: null, reading: true };
const RETENTION = [30, 90, 365, 0] as const;
const SRC_KIND = { ios: "iPhone", ipados: "iPad", watch: "Apple Watch", mac_import: "Apple Health" } as const;
const TABS = [["overview", "概览与同步", "Overview & Sync"], ["profile", "健康档案", "Profile"], ["training", "训练与复盘", "Training & Check-ins"]] as const;
const PANEL_CLS = "data-[inert=true]:hidden";
const colCls = (c: string) => `kulo-settings-table-column kulo-settings-table-${c}`;
const cellCls = (c: string) => `kulo-settings-table-cell kulo-settings-table-${c}`;

const parsePairs = (raw: string): Record<string, readonly [string, string]> =>
  Object.fromEntries(raw.trim().split(/;;\s*|\n/).filter(Boolean).map((e) => {
    const [k, zh, en] = e.trim().split("|");
    return [k!, [zh!, en!] as const];
  }));
const tr = (map: Record<string, readonly [string, string]>, key: string) => {
  const p = Object.hasOwn(map, key) ? map[key] : undefined;
  return p ? t(p[0], p[1]) : key;
};

const CATS = parsePairs(
  "activity|活动|Activity;;heart|心脏|Heart;;vitals|生命体征|Vitals;;sleep|睡眠|Sleep;;"
  + "workouts|锻炼|Workouts;;body|身体测量|Body measurements;;lifestyle|生活方式|Lifestyle",
);
const METRICS = parsePairs(`
steps|步数|Steps;;active_energy_kcal|活动能量|Active energy;;basal_energy_kcal|静息能量|Resting energy
distance_walking_running_m|步行与跑步距离|Walking and running distance;;flights_climbed|爬楼层数|Flights climbed
exercise_minutes|锻炼时间|Exercise minutes;;stand_minutes|站立时间|Stand minutes;;heart_rate_bpm|心率|Heart rate
resting_heart_rate_bpm|静息心率|Resting heart rate;;walking_heart_rate_avg_bpm|平均步行心率|Walking heart rate
hrv_sdnn_ms|心率变异性|Heart rate variability;;hr_recovery_1m_bpm|一分钟心率恢复|One-minute heart rate recovery
vo2_max|最大摄氧量|VO₂ max;;respiratory_rate_rpm|呼吸频率|Respiratory rate;;spo2_pct|血氧饱和度|Blood oxygen
sleeping_wrist_temp_c|睡眠腕温|Sleeping wrist temperature;;sleep_breathing_disturbances|睡眠呼吸紊乱|Sleep breathing disturbances
bp_systolic_mmhg|收缩压|Systolic blood pressure;;bp_diastolic_mmhg|舒张压|Diastolic blood pressure;;blood_glucose_mg_dl|血糖|Blood glucose
daylight_minutes|日照时间|Time in daylight;;env_audio_db|环境音量|Environmental sound;;headphone_audio_db|耳机音量|Headphone audio
dietary_water_ml|饮水量|Water intake;;mindful_minutes|正念时间|Mindful minutes;;state_of_mind_valence|心理状态|State of mind
body_mass_kg|体重|Weight;;height_cm|身高|Height;;body_fat_pct|体脂率|Body fat;;bmi|身体质量指数|BMI
lean_body_mass_kg|去脂体重|Lean body mass;;sleep|睡眠|Sleep;;workouts|锻炼|Workouts
`);
const JOB_LABEL = parsePairs("queued|等待导入|Queued;;running|正在导入|Importing;;succeeded|导入完成|Import complete;;failed|导入失败|Import failed;;cancelled|导入已取消|Import cancelled");
const PAUSED = parsePairs("owner_paused|已暂停|Paused;;topic_archived|话题已归档|Topic archived;;topic_deleted|话题已删除|Topic deleted;;root_rotated|主对话已更换|Main conversation changed");
const COV_STATE: Record<P.AppleHealthMetricCoverageStatus, readonly [string, string, ChipProps["color"]]> = {
  ok: ["有数据", "Available", "success"], no_data: ["无数据", "No data", "default"],
  locked: ["已锁定", "Locked", "warning"], backfilling: ["回填中", "Backfilling", "accent"],
  category_disabled: ["类别已停用", "Category disabled", "warning"], os_unsupported: ["系统不支持", "Unsupported on this OS", "default"],
};

function syncBadge(s: api.AppleHealthOwnerStatusView, ext: P.AppleHealthExtConfig | null | undefined, live?: string) {
  if (s.degraded) return { color: "danger" as const, label: t("已降级", "Degraded") };
  if (s.syncing || live) return { color: "accent" as const, label: t("同步中", "Syncing") };
  if (ext?.sourceState === "owner_paused" || (!s.config.enabled && s.sources.length)) return { color: "warning" as const, label: t("已暂停", "Paused") };
  if (!s.sources.length && s.lastSyncedAt === undefined) return { color: "default" as const, label: t("未配对", "Unpaired") };
  return { color: "success" as const, label: t("已同步", "Synced") };
}

function scheduleLabel(s: P.MainCheckinScheduleSpec): string {
  if (s.kind === "interval") {
    const n = s.everySeconds;
    return n % 3600 === 0 ? t(`每 ${n / 3600} 小时`, `Every ${n / 3600} h`) : n % 60 === 0 ? t(`每 ${n / 60} 分钟`, `Every ${n / 60} min`) : t(`每 ${n} 秒`, `Every ${n} s`);
  }
  const tm = `${String(s.hour).padStart(2, "0")}:${String(s.minute).padStart(2, "0")} · ${s.timezone}`;
  if (s.kind === "daily") return t(`每天 ${tm}`, `Daily ${tm}`);
  const zh = "周日 周一 周二 周三 周四 周五 周六".split(" "), en = "Sun Mon Tue Wed Thu Fri Sat".split(" ");
  const days = s.daysOfWeek.map((d) => t(zh[d]!, en[d]!)).join(t("、", ", "));
  return t(`每周 ${days} ${tm}`, `Weekly ${days} ${tm}`);
}

function errText(c: unknown): string {
  if (api.isHealthOwnerError(c)) return api.healthOwnerErrorMessage();
  if (c instanceof KuloApiError) {
    if (c.message === "clear_epoch_mismatch") {
      return t("健康数据已在其他位置清空。请查看最新状态后再确认。", "Health data was cleared elsewhere. Review the refreshed status before confirming again.");
    }
    if ((c.code ?? c.message) === "health_source_disabled") {
      return t("请先启用 Apple 健康数据源。", "Enable Apple Health before importing.");
    }
  }
  return formatRedactedError(c, t("无法访问 Apple 健康", "Apple Health is unavailable"));
}

function summaryLine(s: api.AppleHealthSummaryPreview, date: string, locale: string): string | null {
  const fmt = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  const steps = s.dailyMetrics.find((r) => r.metric === "steps")?.sum;
  const hr = s.dailyMetrics.find((r) => r.metric === "resting_heart_rate_bpm");
  const rhr = hr?.avg ?? hr?.latest, sleep = s.sleepNights[0]?.totalAsleepSec;
  const parts = [
    steps != null && t(`${fmt.format(steps)} 步`, `${fmt.format(steps)} steps`),
    sleep != null && t(`睡眠 ${fmt.format(sleep / 3600)} 小时`, `${fmt.format(sleep / 3600)} h asleep`),
    rhr != null && t(`静息心率 ${fmt.format(rhr)} 次/分`, `Resting HR ${fmt.format(rhr)} bpm`),
    s.workouts[0]?.activityType,
  ].filter(Boolean);
  return parts.length ? `${date} · ${parts.join(" · ")}` : null;
}

function HealthRow(p: { title: string; titleCls?: string; chip: string; color?: ChipProps["color"]; sub?: ReactNode; actions: ReactNode }) {
  return (
    <div className="kulo-settings-list-row flex-wrap justify-between">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <span className={p.titleCls ?? "text-sm break-words"}>{p.title}</span>
          <Chip size="sm" variant="soft" color={p.color}>{p.chip}</Chip>
        </div>
        {p.sub}
      </div>
      {p.actions}
    </div>
  );
}

const toggleIn = <T,>(all: readonly T[], cur: readonly T[], item: T, on: boolean) => all.filter((c) => (c === item ? on : cur.includes(c)));

export function AppleHealthConfigModal({ open, connected, onClose }: { open: boolean; connected: boolean; onClose: () => void }) {
  const { locale } = useI18n();
  const [tab, setTab] = useState<HealthTab>("overview");
  const [data, setData] = useState<Loaded>(EMPTY);
  const [reload, setReload] = useState(0);
  const [readErr, setReadErr] = useState<string>();
  const [actErr, setActErr] = useState<string>();
  const [confirm, setConfirm] = useState<Confirm>();
  const [pending, setPending] = useState<"config" | "upload" | "delete">();
  const activeRead = useRef<AbortController | null>(null);
  const refresh = useRef(false), mutating = useRef(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const retFocus = useRef<HTMLElement>(null), closeRef = useRef<HTMLButtonElement>(null);

  const { status, ext, coverage, checkins, summary, job, reading } = data;
  const liveJob = job?.status === "running" || job?.status === "queued" ? job.jobId : undefined;
  const patch = (p: Partial<Loaded> | ((c: Loaded) => Loaded)) => setData((c) => (typeof p === "function" ? p(c) : { ...c, ...p }));
  const readFailed = (c: unknown) => {
    if (api.isHealthOwnerError(c)) { setData({ checkins: null, reading: false }); setConfirm(undefined); }
    setReadErr(errText(c));
  };

  useEffect(() => {
    setReadErr(undefined);
    if (!open || !connected) { setData(EMPTY); setConfirm(undefined); setActErr(undefined); return; }
    if (mutating.current) { refresh.current = true; return; }
    patch({ reading: true });
    const ctrl = new AbortController();
    activeRead.current = ctrl;
    const opt = async <T,>(req: Promise<T>) => {
      try { return await req; }
      catch (c) { if (!ctrl.signal.aborted && !(c instanceof KuloApiError && c.status === 404)) setReadErr(errText(c)); return undefined; }
    };
    void (async () => {
      try {
        const next = await api.fetchAppleHealthStatus(ctrl.signal);
        if (ctrl.signal.aborted) return;
        patch({ status: next, job: next.importJob, summary: undefined });
        const [nextExt, metrics, sched, prev] = await Promise.all([
          opt(next.ext ? P.AppleHealthExtConfigSchema.parseAsync(next.ext) : api.fetchAppleHealthExtConfig(ctrl.signal)),
          opt(api.fetchAppleHealthCoverage(ctrl.signal)),
          opt(api.fetchAppleHealthCheckins(ctrl.signal)),
          next.latestDate ? opt(api.fetchAppleHealthSummary(next.latestDate, ctrl.signal)) : undefined,
        ]);
        if (!ctrl.signal.aborted) patch({ ext: nextExt, coverage: metrics, checkins: sched?.filter((i) => i.domain === "health") ?? null, summary: prev });
      } catch (c) { if (!ctrl.signal.aborted) readFailed(c); }
      finally {
        if (!ctrl.signal.aborted) patch({ reading: false });
        if (ctrl === activeRead.current) activeRead.current = null;
      }
    })();
    return () => ctrl.abort();
  }, [open, connected, reload]);

  usePolling(async () => {
    if (!liveJob) return;
    try {
      const next = await api.fetchAppleHealthImportJob(liveJob);
      patch({ job: next });
      if (next.status !== "running" && next.status !== "queued") setReload((n) => n + 1);
    } catch (c) {
      if (c instanceof KuloApiError && c.status === 404) { patch({ job: undefined }); setReload((n) => n + 1); }
      else readFailed(c);
    }
  }, 1000, { enabled: Boolean(open && connected && liveJob), pauseWhenHidden: false });

  const run = async (kind: NonNullable<typeof pending>, fn: () => Promise<void>) => {
    if (!connected || !status || mutating.current) return;
    mutating.current = true; refresh.current = Boolean(activeRead.current); activeRead.current?.abort();
    setPending(kind); setActErr(undefined);
    try { await fn(); }
    catch (c) {
      if (api.isHealthOwnerError(c)) { refresh.current = false; readFailed(c); return; }
      if (c instanceof KuloApiError && c.status === 409) refresh.current = true;
      setActErr(errText(c));
    } finally {
      mutating.current = false;
      if (refresh.current) setReload((n) => n + 1);
      setPending(undefined);
    }
  };

  const save = (p: P.AppleHealthOwnerConfigUpdate) => run("config", async () => {
    const cfg = await api.updateAppleHealthConfig(p);
    patch((c) => ({ ...c, status: c.status && { ...c.status, config: cfg } }));
    if (p.enabled !== undefined && ext) {
      try { patch({ ext: await api.updateAppleHealthExtConfig({ sourceState: p.enabled ? "receiving" : "owner_paused" }) }); }
      catch (c) { refresh.current = true; throw c; }
    }
    if (p.retentionDays !== undefined) refresh.current = true;
  });

  const ask = (next: Confirm, el: Element) => { retFocus.current = el instanceof HTMLElement ? el : null; setConfirm(next); };
  const applyDel = () => run("delete", async () => {
    if (!confirm) return;
    try {
      if (confirm.kind === "clear") {
        const res = await api.clearAppleHealthData(confirm.epoch);
        patch((c) => ({
          ...c, job: undefined, summary: undefined,
          status: c.status && {
            config: c.status.config, clearEpoch: res.clearEpoch, clearedAt: res.clearedAt,
            totalDays: 0, totalWorkouts: 0, totalSleepNights: 0, sources: [],
          },
        }));
      } else if (confirm.kind === "checkin") {
        await api.deleteAppleHealthCheckin(confirm.item.id);
        patch((c) => ({ ...c, checkins: c.checkins?.filter((i) => i.id !== confirm.item.id) ?? null }));
        return;
      } else {
        await api.deleteAppleHealthSource(confirm.src.sourceDeviceId);
        patch((c) => ({
          ...c, summary: undefined,
          status: c.status && {
            ...c.status,
            sources: c.status.sources.filter((s) => s.sourceDeviceId !== confirm.src.sourceDeviceId),
          },
        }));
      }
      refresh.current = true;
    } finally { setConfirm(undefined); }
  });

  const cfg = status?.config, blocked = !connected || !status || Boolean(pending);
  const badge = status && syncBadge(status, ext, liveJob);
  const preview = summary && status?.latestDate ? summaryLine(summary, status.latestDate, locale) : null;
  const sw = (label: string, on: boolean, onChange: (v: boolean) => void, off = blocked) => (
    <SwitchRow key={label} label={label} ariaLabel={label} isSelected={on} isDisabled={off} onChange={onChange} />
  );
  const gBtn = (zh: string, en: string, target: string, onPress: (e: { target: Element }) => void) => (
    <Button size="sm" variant="ghost" isDisabled={blocked} aria-label={t(`${zh} ${target}`, `${en} ${target}`)} onPress={onPress}>{t(zh, en)}</Button>
  );
  const cProps = confirm?.kind === "clear" ? {
    title: t("清空所有健康数据？", "Clear all health data?"), confirmLabel: t("清空所有健康数据", "Clear all health data"),
    description: t("中枢将永久删除全部已同步和已导入的健康记录，并取消正在进行的导入。", "The Hub will permanently delete all synced and imported health records and cancel active imports."),
  } : confirm?.kind === "checkin" ? {
    title: t("删除此定时复盘？", "Delete this check-in?"), confirmLabel: t("删除", "Delete"),
    description: t(`将删除「${confirm.item.title}」的定时复盘。`, `Delete the scheduled check-in “${confirm.item.title}”.`),
  } : {
    title: t("移除此数据源？", "Remove this source?"), confirmLabel: t("移除数据源", "Remove source"),
    description: t(`中枢将删除来自「${confirm?.src.deviceName ?? ""}」的健康记录。`, `The Hub will delete health records from ${confirm?.src.deviceName ?? ""}.`),
  };

  const renderOverview = () => status && cfg && badge && (
    <div className="kulo-form-stack">
      <SettingsList label={t("同步与对话访问", "Sync and chat access")}>
        <div className="kulo-settings-list-row justify-between">
          <div className="min-w-0">
            <span className="text-sm text-foreground">{t("同步状态", "Sync status")}</span>
            {status.earliestDate && status.latestDate && <p className="text-sm tabular-nums">{status.earliestDate} – {status.latestDate}</p>}
            <p className="text-sm text-muted">
              {t(`${status.totalDays} 天 · ${status.totalWorkouts} 次锻炼 · ${status.totalSleepNights} 晚睡眠`,
                `${status.totalDays} days · ${status.totalWorkouts} workouts · ${status.totalSleepNights} nights of sleep`)}
            </p>
            {preview && <p className="text-sm">{preview}</p>}
          </div>
          <Chip size="sm" variant="soft" color={badge.color}>{badge.label}</Chip>
        </div>
        {status.degraded && status.degradedReason && <StatusAlert status="warning"><span className="break-words">{P.redactSensitiveText(status.degradedReason)}</span></StatusAlert>}
        {sw(t("启用 Apple 健康数据源", "Enable Apple Health"), cfg.enabled && ext?.sourceState !== "owner_paused", (enabled) => void save({ enabled }), blocked || ext === undefined)}
        {sw(t("允许 Kulo 对话读取健康数据", "Allow Kulo chat to read health data"), cfg.aiAccessEnabled, (aiAccessEnabled) => void save({ aiAccessEnabled }))}
      </SettingsList>
      <p className="text-sm text-muted">
        {t("开启对话访问后，Kulo 会将你查询的健康摘要发送给已配置的 AI 模型提供商。开启集群同步后，中枢会将 health.sqlite 加密复制到配对的备用中枢。",
          "When chat access is on, Kulo sends the health summaries you request to your configured AI model provider. With cluster sync enabled, health.sqlite is replicated over an encrypted connection to paired standby Hubs.")}
      </p>
      <FoldSection title={t("指标覆盖诊断", "Metrics coverage")}>
        <SettingsTable
          ariaLabel={t("指标覆盖诊断", "Metrics coverage")}
          columns={
            <>
              <Table.Column id="metric" isRowHeader className={colCls("primary")}>{t("指标", "Metric")}</Table.Column>
              <Table.Column id="status" className={colCls("status")}>{t("状态", "Status")}</Table.Column>
              <Table.Column id="recent30d" className={colCls("meta")}>{t("近 30 天覆盖", "30-day coverage")}</Table.Column>
              <Table.Column id="lastDate" className={colCls("meta")}>{t("最近数据日", "Latest date")}</Table.Column>
            </>
          }
          emptyState={
            <div className="kulo-table-empty-state" role="status">
              {reading ? <Spinner size="sm" aria-label={t("读取指标覆盖", "Loading coverage")} /> : coverage ? t("暂无覆盖数据", "No coverage data yet") : t("指标覆盖不可用", "Coverage unavailable")}
            </div>
          }
        >
          {(coverage?.items ?? []).map((item) => {
            const name = tr(METRICS, item.metric), [zh, en, color] = COV_STATE[item.status];
            return (
              <Table.Row key={item.metric} id={item.metric} textValue={name}>
                <Table.Cell className={cellCls("primary")}>{name}</Table.Cell>
                <Table.Cell className={cellCls("status")}><Chip size="sm" variant="soft" color={color}>{t(zh, en)}</Chip></Table.Cell>
                <Table.Cell className={`${cellCls("meta")} tabular-nums`}>{item.recent30dDays === undefined ? "—" : t(`${item.recent30dDays} 天`, `${item.recent30dDays} d`)}</Table.Cell>
                <Table.Cell className={`${cellCls("meta")} tabular-nums`}>{item.lastSampleDate ?? "—"}</Table.Cell>
              </Table.Row>
            );
          })}
        </SettingsTable>
      </FoldSection>
      <SettingsList label={t("数据保留", "Data retention")}>
        <SelectField
          layout="settings" choice label={t("数据保留时间", "Keep health data for")} value={String(cfg.retentionDays)} isDisabled={blocked}
          options={RETENTION.map((d) => ({ value: String(d), label: d === 0 ? t("永久", "Forever") : t(`${d} 天`, `${d} days`) }))}
          onChange={(k) => { const d = RETENTION.find((o) => String(o) === k); if (d !== undefined) void save({ retentionDays: d }); }}
        />
      </SettingsList>
      <h4 className="kulo-group-title">{t("同步类别", "Categories to sync")}</h4>
      <SettingsList label={t("允许同步的健康类别", "Allowed health categories")}>
        {P.APPLE_HEALTH_CATEGORIES.map((cat) =>
          sw(tr(CATS, cat), cfg.allowedCategories.includes(cat), (sel) => void save({
            allowedCategories: toggleIn(P.APPLE_HEALTH_CATEGORIES, cfg.allowedCategories, cat, sel),
          })),
        )}
        {ext && P.APPLE_HEALTH_EXT_CATEGORIES.map((cat) =>
          sw(tr(CATS, cat), ext.extAllowedCategories.includes(cat), (sel) => void run("config", async () => {
            patch({ ext: await api.updateAppleHealthExtConfig({ extAllowedCategories: toggleIn(P.APPLE_HEALTH_EXT_CATEGORIES, ext.extAllowedCategories, cat, sel) }) });
          })),
        )}
      </SettingsList>
      <h4 className="kulo-group-title">{t("已连接的数据源", "Connected sources")}</h4>
      {!status.sources.length ? <p className="text-sm text-muted">{t("尚无设备或导出文件同步数据。", "No device or export has synced data yet.")}</p> : (
        <SettingsList label={t("健康数据源", "Health sources")}>
          {status.sources.map((src) => (
            <HealthRow
              key={src.sourceDeviceId} title={src.deviceName} chip={SRC_KIND[src.sourceKind]}
              sub={src.lastSyncedAt !== undefined && <span className="text-xs text-muted">{api.formatHealthTime(src.lastSyncedAt, locale)}</span>}
              actions={gBtn("移除", "Remove", src.deviceName, (e) => ask({ kind: "remove", src }, e.target))}
            />
          ))}
        </SettingsList>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <input ref={fileRef} type="file" accept=".zip,.xml" className="hidden" disabled={blocked || !cfg.enabled || Boolean(liveJob)} onChange={(e) => {
          const f = e.currentTarget.files?.[0];
          e.currentTarget.value = "";
          if (f) void run("upload", async () => { patch({ job: await api.uploadAppleHealthExport(f) }); refresh.current = true; });
        }} />
        <Button
          variant="secondary" isPending={pending === "upload"}
          isDisabled={blocked || !cfg.enabled || Boolean(liveJob)}
          onPress={() => fileRef.current?.click()}
        >
          {t("导入健康导出文件 (ZIP / XML)", "Import health export (ZIP / XML)")}
        </Button>
        <Button variant="danger" isDisabled={blocked} onPress={(e) => ask({ kind: "clear", epoch: status.clearEpoch }, e.target)}>{t("清空所有健康数据", "Clear all health data")}</Button>
      </div>
    </div>
  );

  const renderTraining = () => status && cfg && (
    <div className="kulo-form-stack">
      {checkins !== null && (
        <>
          <h4 className="kulo-group-title">{t("定时复盘", "Scheduled check-ins")}</h4>
          {!checkins.length ? <p className="text-sm text-muted">{t("暂无健康定时复盘。", "No scheduled health check-ins.")}</p> : (
            <SettingsList label={t("健康定时复盘", "Scheduled health check-ins")}>
              {checkins.map((c) => (
                <HealthRow
                  key={c.id} title={c.title} titleCls="kulo-item-title break-words"
                  chip={c.enabled ? t("已启用", "Active") : tr(PAUSED, c.pausedReason ?? "owner_paused")} color={c.enabled ? "success" : "warning"}
                  sub={<span className="kulo-item-description">{scheduleLabel(c.schedule)}</span>}
                  actions={
                    <div className="flex flex-wrap gap-2">
                      {gBtn(c.enabled ? "暂停" : "恢复", c.enabled ? "Pause" : "Resume", c.title, () => void run("config", async () => {
                        const next = await api.updateAppleHealthCheckin(c.id, { enabled: !c.enabled });
                        patch((st) => ({ ...st, checkins: st.checkins?.map((i) => i.id === next.id ? next : i) ?? null }));
                      }))}
                      {gBtn("删除", "Delete", c.title, (e) => ask({ kind: "checkin", item: c }, e.target))}
                    </div>
                  }
                />
              ))}
            </SettingsList>
          )}
        </>
      )}
      <AppleHealthTrainingSection key={status.clearEpoch} connected={connected} reloadKey={reload} healthEnabled={cfg.enabled && ext?.sourceState !== "owner_paused"} fallbackFocusRef={closeRef} />
    </div>
  );

  return (
    <>
      <AppModal
        open={open} onClose={() => { if (!pending && !confirm) onClose(); }}
        title={t("Apple 健康", "Apple Health")} size="lg" busy={Boolean(pending || confirm)}
        hideCloseButton bodyClassName="kulo-form-stack"
        headerAction={<Modal.CloseTrigger ref={closeRef} className="static" isDisabled={Boolean(pending)} aria-label={t("关闭 Apple 健康设置", "Close Apple Health settings")} />}
      >
        {!connected && <p role="status">{t("中枢已离线", "Hub offline")}</p>}
        {connected && !status && !readErr && <Spinner size="sm" aria-label={t("读取健康数据设置", "Loading health settings")} />}
        {readErr && <StatusAlert status="warning" action={<Button size="sm" variant="secondary" onPress={() => setReload((n) => n + 1)}>{t("重试", "Retry")}</Button>}>{readErr}</StatusAlert>}
        {actErr && <StatusAlert status="danger">{actErr}</StatusAlert>}
        {job && (
          <div role="status" className="flex flex-wrap items-center gap-2 rounded-xl bg-surface-secondary px-3 py-2 text-sm">
            {liveJob && <Spinner size="sm" />}
            <span>
              {tr(JOB_LABEL, job.status)}
              {job.status === "running" && job.progressRecords !== undefined && t(` · 已读取 ${job.progressRecords} 条`, ` · ${job.progressRecords} records read`)}
              {job.status === "failed" && job.error && ` · ${P.redactSensitiveText(job.error)}`}
            </span>
          </div>
        )}
        {connected && status && cfg && badge && (
          <Tabs selectedKey={tab} className="flex min-w-0 flex-col gap-4" onSelectionChange={(k) => { if (k === "overview" || k === "profile" || k === "training") setTab(k); }}>
            <Tabs.ListContainer className="w-fit max-w-full min-w-0 shrink-0">
              <Tabs.List aria-label={t("Apple 健康分区", "Apple Health sections")} className="w-max">
                {TABS.map(([id, zh, en]) => <Tabs.Tab key={id} id={id} className="w-auto shrink-0 whitespace-nowrap">{t(zh, en)}<Tabs.Indicator /></Tabs.Tab>)}
              </Tabs.List>
            </Tabs.ListContainer>
            <Tabs.Panel id="overview" shouldForceMount className={PANEL_CLS}>{renderOverview()}</Tabs.Panel>
            <Tabs.Panel id="profile" shouldForceMount className={PANEL_CLS}><AppleHealthProfileSection key={status.clearEpoch} connected={connected} reloadKey={reload} /></Tabs.Panel>
            <Tabs.Panel id="training" shouldForceMount className={PANEL_CLS}>{renderTraining()}</Tabs.Panel>
          </Tabs>
        )}
      </AppModal>
      <ConfirmDialog
        open={Boolean(confirm)} status="danger" isPending={pending === "delete"} isConfirmDisabled={!connected}
        {...cProps} onCancel={() => setConfirm(undefined)} onConfirm={() => void applyDel()}
        onCloseComplete={() => requestAnimationFrame(() => { const el = retFocus.current; (el?.isConnected ? el : closeRef.current)?.focus(); })}
      />
    </>
  );
}
